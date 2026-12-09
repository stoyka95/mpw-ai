import { closeSync, openSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { ReadStream, WriteStream } from 'node:tty';
import { AuditLog } from '../audit.js';
import { ImapBackend } from '../backend/imap.js';
import { buildRfc822, createSmtpSender, type OutgoingMessage } from '../backend/smtp.js';
import { resolveSpecialFolders } from '../backend/special-resolve.js';
import { loadConfig } from '../config/loader.js';
import { auditPath, outboxDir } from '../config/paths.js';
import type { Limits } from '../config/schema.js';
import { getPassword } from '../config/secrets.js';
import { MpwError } from '../errors.js';
import { t, type Lang } from '../i18n.js';
import { approveEntry, type ApproveDeps } from '../outbox/approve.js';
import { Outbox, type OutboxEntry } from '../outbox/outbox.js';
import { resolveEndpoints } from '../providers/detect.js';
import { assertFolderAllowed, hasPermission, isFolderAllowed } from '../security/policy.js';
import { stripInvisible } from '../security/sanitize.js';
import { UsageError, type Io } from './io.js';

export interface OutboxCliDeps {
  outbox?: Outbox;
  audit?: AuditLog;
  limits?: Limits;
  /** The current config of the entry's account (sender + recipient policy); default: loaded from the config. */
  account?: ApproveDeps['account'];
  /**
   * Where the human answers. Default: the real controlling terminal (`/dev/tty`, `CONIN$` on Windows), and
   * only when stdin and stderr are TTYs. Tests inject a fake.
   */
  terminal?: Terminal;
  /** Test seams; the defaults use loadConfig + SMTP + IMAP. */
  send?(entry: OutboxEntry): Promise<{ messageId: string; raw: Buffer }>;
  saveSentCopy?(entry: OutboxEntry, raw: Buffer): Promise<void>;
}

// Built from escaped code point ranges (control characters, C1, bidi marks, zero-width, tag characters).
const UNSAFE_RANGES =
  '\\u0000-\\u0008\\u000b-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u2028\\u2029\\u202a-\\u202e\\u2060-\\u2069\\ufeff\\u{e0000}-\\u{e007f}';
const UNSAFE_CHAR = new RegExp(`^[${UNSAFE_RANGES}]$`, 'u');

function isUnsafe(ch: string): boolean {
  // Everything the security layer strips from mail text (soft fillers, U+034F, U+180B..., variation
  // selector supplement, ...) plus the ranges above.
  return UNSAFE_CHAR.test(ch) || stripInvisible(ch).removed > 0;
}

/**
 * Makes text safe to show in a terminal and honest to the approver: control sequences, bidi marks and
 * invisible characters (every character `stripInvisible` would remove) are shown as <U+XXXX> instead of
 * being interpreted or silently hidden.
 */
export function visible(text: string): string {
  let out = '';
  for (const ch of text) {
    if (isUnsafe(ch)) {
      const cp = ch.codePointAt(0) ?? 0;
      out += `<U+${cp.toString(16).toUpperCase().padStart(4, '0')}>`;
    } else {
      out += ch;
    }
  }
  return out;
}

/** Max body characters printed in the approval view (the rest is available via `outbox show`). */
export const APPROVAL_BODY_CHARS = 4000;

export function formatEntry(entry: OutboxEntry, lang: Lang, opts: { maxBodyChars?: number } = {}): string {
  let body = entry.body;
  let more = 0;
  if (opts.maxBodyChars !== undefined && body.length > opts.maxBodyChars) {
    let cut = opts.maxBodyChars;
    const last = body.charCodeAt(cut - 1);
    if (last >= 0xd800 && last <= 0xdbff) cut--; // do not split a surrogate pair
    more = body.length - cut;
    body = body.slice(0, cut);
  }
  const lines = [
    `${t('outbox.id', lang)}: ${entry.id}  (${entry.status})`,
    `${t('outbox.account', lang)}: ${visible(entry.account)}`,
    `From: ${visible(entry.from)}`,
    `To: ${visible(entry.to.join(', '))}`,
    `Cc: ${visible(entry.cc.join(', ')) || '-'}`,
    `Subject: ${visible(entry.subject)}`,
    `In-Reply-To: ${visible(entry.inReplyTo ?? '-')}`,
    `${t('outbox.created', lang)}: ${entry.createdAt}`,
    `${t('outbox.expires', lang)}: ${entry.expiresAt}`,
    `SHA-256: ${entry.sha256}`,
    '',
    visible(body),
  ];
  if (more > 0) lines.push('', t('outbox.truncated', lang, { n: more, id: entry.id }));
  return lines.join('\n');
}

/** Compact summary printed right above the confirmation prompt (on the terminal the human types at). */
export function approvalSummary(entry: OutboxEntry, lang: Lang): string {
  return [
    '----------------------------------------',
    `From: ${visible(entry.from)}`,
    `To: ${visible(entry.to.join(', '))}`,
    `Cc: ${visible(entry.cc.join(', ')) || '-'}`,
    `Subject: ${visible(entry.subject)}`,
    t('outbox.body_chars', lang, { n: entry.body.length }),
    `${t('outbox.expires', lang)}: ${entry.expiresAt}`,
  ].join('\n');
}

/**
 * The human's terminal. Approval must be typed by a person: answers are never read from a pipe or a file,
 * so a model that can run shell commands cannot approve with `echo yes | mpw-ai outbox approve <id>`.
 */
export interface Terminal {
  /** True only when a person can be typing (stdin AND stderr are terminals). */
  isInteractive(): boolean;
  /** Writes `prompt` to the terminal and returns the typed line. */
  ask(prompt: string): Promise<string>;
}

/** Opens the controlling terminal directly (POSIX `/dev/tty`, Windows `CONIN$` / `CONOUT$`). */
async function askOnControllingTerminal(prompt: string): Promise<string> {
  const win = process.platform === 'win32';
  let rfd: number | undefined;
  let wfd: number | undefined;
  let input: ReadStream;
  let output: WriteStream;
  try {
    rfd = openSync(win ? 'CONIN$' : '/dev/tty', 'r');
    wfd = openSync(win ? 'CONOUT$' : '/dev/tty', 'w');
    input = new ReadStream(rfd);
    output = new WriteStream(wfd);
  } catch (err) {
    if (rfd !== undefined) {
      try {
        closeSync(rfd);
      } catch {
        /* ignore */
      }
    }
    if (wfd !== undefined) {
      try {
        closeSync(wfd);
      } catch {
        /* ignore */
      }
    }
    if (!win) {
      throw new MpwError(
        'permission_denied',
        'No controlling terminal is available to type the approval on.',
        {
          hint: 'Run `mpw-ai outbox approve <id>` yourself in a terminal window.',
          cause: err,
        },
      );
    }
    // Windows consoles that cannot be opened by name: stdin/stderr are TTYs (checked by the caller).
    return askOnStdio(prompt);
  }
  const rl = createInterface({ input, output, terminal: true });
  try {
    return await rl.question(prompt);
  } catch {
    return ''; // closed terminal = no confirmation
  } finally {
    rl.close();
    input.destroy();
    output.destroy();
  }
}

async function askOnStdio(prompt: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await rl.question(prompt);
  } catch {
    return '';
  } finally {
    rl.close();
  }
}

export function systemTerminal(): Terminal {
  return {
    isInteractive: () => process.stdin.isTTY === true && process.stderr.isTTY === true,
    ask: askOnControllingTerminal,
  };
}

/** Real SMTP send + IMAP sent copy, resolved from the config. Throws before any prompt if impossible. */
async function realSender(entry: OutboxEntry): Promise<{
  limits: Limits;
  account: ApproveDeps['account'];
  send: NonNullable<OutboxCliDeps['send']>;
  saveSentCopy: NonNullable<OutboxCliDeps['saveSentCopy']>;
}> {
  const config = await loadConfig();
  const account = config.accounts[entry.account];
  if (!account) {
    throw new MpwError('not_found', `Account "${entry.account}" of this outbox entry is not in the config.`);
  }
  if (!hasPermission(account, 'send')) {
    throw new MpwError(
      'permission_denied',
      `Account "${entry.account}" does not have the "send" permission.`,
    );
  }
  const resolved = await resolveEndpoints(account);
  if (!resolved.smtp) {
    throw new MpwError('config', `No SMTP server could be determined for account "${entry.account}".`, {
      hint: 'Set smtp.host / MPW_SMTP_HOST.',
    });
  }
  const smtp = resolved.smtp;
  const username = account.username ?? account.email;
  const pw = (): Promise<string> => getPassword(account);
  return {
    limits: config.limits,
    account: { email: account.email, allowedRecipientDomains: account.allowedRecipientDomains },
    send: async (e) => {
      const msg: OutgoingMessage = {
        from: e.from,
        to: e.to,
        cc: e.cc,
        subject: e.subject,
        text: e.body,
        ...(e.inReplyTo ? { inReplyTo: e.inReplyTo, references: [e.inReplyTo] } : {}),
      };
      const raw = await buildRfc822(msg);
      const sender = createSmtpSender({
        endpoint: smtp,
        username,
        getPassword: pw,
        insecureTls: account.insecureTls,
      });
      try {
        const result = await sender.send(msg, raw);
        return { messageId: result.messageId, raw };
      } finally {
        sender.close();
      }
    },
    saveSentCopy: async (_e, raw) => {
      const backend = new ImapBackend({
        accountId: entry.account,
        endpoint: resolved.imap,
        username,
        getPassword: pw,
        insecureTls: account.insecureTls,
      });
      try {
        const resolution = await resolveSpecialFolders(
          backend,
          await backend.listFolders(),
          account.folders.special ?? {},
          { isAllowed: (path) => isFolderAllowed(account, path) },
        );
        const sent = resolution.mapping.sent;
        if (!sent) throw new MpwError('not_found', 'No Sent folder found; the sent copy was not saved.');
        assertFolderAllowed(account, sent);
        await backend.append(sent, raw, ['\\Seen']);
      } finally {
        await backend.close().catch(() => undefined);
      }
    },
  };
}

export async function runOutbox(
  positionals: string[],
  lang: Lang,
  io: Io,
  deps: OutboxCliDeps = {},
): Promise<number> {
  const [sub, id] = positionals;
  const outbox = deps.outbox ?? new Outbox(outboxDir());

  if (sub === 'list') {
    const entries = outbox.list();
    if (entries.length === 0) {
      io.out(t('outbox.empty', lang));
      return 0;
    }
    for (const e of entries) {
      const subject = visible(e.subject).slice(0, 50);
      io.out(`${e.id}  ${e.status.padEnd(8)} ${visible(e.account)}  ${visible(e.createdAt)}  ${subject}`);
    }
    return 0;
  }

  if (sub !== 'show' && sub !== 'approve' && sub !== 'reject') {
    throw new UsageError('outbox.usage');
  }
  if (!id) throw new UsageError('outbox.needs_id', { sub });

  if (sub === 'show') {
    io.out(formatEntry(outbox.get(id), lang));
    return 0;
  }

  const audit = deps.audit ?? new AuditLog(auditPath());

  if (sub === 'reject') {
    const release = outbox.lock(id);
    if (!release) {
      throw new MpwError('permission_denied', `Outbox entry ${id} is currently locked by another process.`);
    }
    try {
      const entry = outbox.get(id);
      if (entry.status !== 'pending') {
        throw new MpwError(
          'permission_denied',
          `Outbox entry ${id} is not pending (status: ${entry.status}).`,
        );
      }
      outbox.markRejected(id);
      audit.write({ tool: 'outbox_reject', account: entry.account, result: 'ok', outboxId: id });
      io.out(t('outbox.rejected', lang, { id }));
      return 0;
    } finally {
      release();
    }
  }

  // approve: only a person at a terminal may do this (checked before anything else is touched)
  const terminal = deps.terminal ?? systemTerminal();
  if (!terminal.isInteractive()) throw new UsageError('outbox.needs_tty');

  const entry = outbox.get(id);
  let { send, saveSentCopy, limits, account } = deps;
  if (!send || !saveSentCopy || !limits || !account) {
    const real = await realSender(entry);
    send ??= real.send;
    saveSentCopy ??= real.saveSentCopy;
    limits ??= real.limits;
    account ??= real.account;
  }
  const result = await approveEntry(id, {
    outbox,
    limits,
    account,
    audit,
    send,
    saveSentCopy,
    confirm: async (e) => {
      io.out(formatEntry(e, lang, { maxBodyChars: APPROVAL_BODY_CHARS }));
      io.out('');
      const answer = await terminal.ask(`${approvalSummary(e, lang)}\n${t('outbox.prompt', lang)}`);
      return answer.trim() === 'yes';
    },
  });
  if (result === 'sent') {
    io.out(t('outbox.sent', lang, { id }));
    return 0;
  }
  io.out(t('outbox.declined', lang, { id }));
  return 1;
}
