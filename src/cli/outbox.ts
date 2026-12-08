import { createInterface } from 'node:readline/promises';
import { AuditLog } from '../audit.js';
import { ImapBackend } from '../backend/imap.js';
import { buildRfc822, createSmtpSender, type OutgoingMessage } from '../backend/smtp.js';
import { mapSpecialFolders } from '../backend/special-folders.js';
import { loadConfig } from '../config/loader.js';
import { auditPath, outboxDir } from '../config/paths.js';
import type { Limits } from '../config/schema.js';
import { getPassword } from '../config/secrets.js';
import { MpwError } from '../errors.js';
import { t, type Lang } from '../i18n.js';
import { approveEntry } from '../outbox/approve.js';
import { Outbox, type OutboxEntry } from '../outbox/outbox.js';
import { resolveEndpoints } from '../providers/detect.js';
import { hasPermission } from '../security/policy.js';
import { UsageError, type Io } from './io.js';

export interface OutboxCliDeps {
  outbox?: Outbox;
  audit?: AuditLog;
  limits?: Limits;
  /** Reads the confirmation answer; default: readline prompt on stdin/stderr. */
  readAnswer?(prompt: string): Promise<string>;
  /** Test seams; the defaults use loadConfig + SMTP + IMAP. */
  send?(entry: OutboxEntry): Promise<{ messageId: string; raw: Buffer }>;
  saveSentCopy?(entry: OutboxEntry, raw: Buffer): Promise<void>;
}

// Built from escaped code point ranges (control characters, C1, bidi marks, zero-width, tag characters).
const UNSAFE_RANGES =
  '\\u0000-\\u0008\\u000b-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u2028\\u2029\\u202a-\\u202e\\u2060-\\u2069\\ufeff\\u{e0000}-\\u{e007f}';
const UNSAFE_CHARS = new RegExp(`[${UNSAFE_RANGES}]`, 'gu');

/**
 * Makes text safe to show in a terminal and honest to the approver: control sequences, bidi marks and
 * invisible characters are shown as <U+XXXX> instead of being interpreted or silently hidden.
 */
export function visible(text: string): string {
  return text.replace(UNSAFE_CHARS, (ch) => {
    const cp = ch.codePointAt(0) ?? 0;
    return `<U+${cp.toString(16).toUpperCase().padStart(4, '0')}>`;
  });
}

export function formatEntry(entry: OutboxEntry, lang: Lang): string {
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
    visible(entry.body),
  ];
  return lines.join('\n');
}

async function defaultReadAnswer(prompt: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await rl.question(prompt);
  } catch {
    return ''; // closed stdin = no confirmation
  } finally {
    rl.close();
  }
}

/** Real SMTP send + IMAP sent copy, resolved from the config. Throws before any prompt if impossible. */
async function realSender(entry: OutboxEntry): Promise<{
  limits: Limits;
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
        const sent = mapSpecialFolders(await backend.listFolders()).sent;
        if (!sent) throw new MpwError('not_found', 'No Sent folder found; the sent copy was not saved.');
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
      io.out(`${e.id}  ${e.status.padEnd(8)} ${e.account}  ${e.createdAt}  ${subject}`);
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
    const entry = outbox.get(id);
    if (entry.status !== 'pending') {
      throw new MpwError('permission_denied', `Outbox entry ${id} is not pending (status: ${entry.status}).`);
    }
    outbox.markRejected(id);
    audit.write({ tool: 'outbox_reject', account: entry.account, result: 'ok', outboxId: id });
    io.out(t('outbox.rejected', lang, { id }));
    return 0;
  }

  // approve
  const entry = outbox.get(id);
  let { send, saveSentCopy, limits } = deps;
  if (!send || !saveSentCopy || !limits) {
    const real = await realSender(entry);
    send ??= real.send;
    saveSentCopy ??= real.saveSentCopy;
    limits ??= real.limits;
  }
  const readAnswer = deps.readAnswer ?? defaultReadAnswer;
  const result = await approveEntry(id, {
    outbox,
    limits,
    audit,
    send,
    saveSentCopy,
    confirm: async (e) => {
      io.out(formatEntry(e, lang));
      io.out('');
      const answer = await readAnswer(t('outbox.prompt', lang));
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
