import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditLog } from '../../src/audit.js';
import {
  APPROVAL_BODY_CHARS,
  runOutbox,
  systemTerminal,
  visible,
  type OutboxCliDeps,
} from '../../src/cli/outbox.js';
import { UsageError } from '../../src/cli/io.js';
import { DEFAULT_LIMITS } from '../../src/config/schema.js';
import { Outbox, type OutboxRequest } from '../../src/outbox/outbox.js';
import { captureIo } from './helpers.js';

const req: OutboxRequest = {
  account: 'work',
  from: 'user@example.test',
  to: ['a@example.test'],
  cc: ['c@example.test'],
  subject: 'Subject line',
  body: 'The whole body',
  inReplyTo: '<orig@example.test>',
};

let root: string;
let clock: Date;
let outbox: Outbox;
let send: ReturnType<typeof vi.fn>;
let saveSentCopy: ReturnType<typeof vi.fn>;

function deps(answer: string): OutboxCliDeps & { prompts: string[] } {
  const prompts: string[] = [];
  return {
    prompts,
    outbox,
    audit: new AuditLog(null),
    limits: DEFAULT_LIMITS,
    account: { email: 'user@example.test' },
    send: send as unknown as NonNullable<OutboxCliDeps['send']>,
    saveSentCopy: saveSentCopy as unknown as NonNullable<OutboxCliDeps['saveSentCopy']>,
    terminal: {
      isInteractive: () => true,
      ask: async (p) => {
        prompts.push(p);
        return answer;
      },
    },
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mpw-cli-outbox-'));
  clock = new Date('2026-12-08T10:00:00Z');
  outbox = new Outbox(join(root, 'outbox'), () => clock);
  send = vi.fn(async () => ({ messageId: '<m@x>', raw: Buffer.from('raw') }));
  saveSentCopy = vi.fn(async () => undefined);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('outbox approve', () => {
  it('prints the whole message and sends only on exact "yes"', async () => {
    const e = outbox.create(req);
    const io = captureIo();
    const d = deps('yes');
    expect(await runOutbox(['approve', e.id], 'en', io, d)).toBe(0);
    const shown = io.stdout.join('\n');
    for (const part of [
      'From: user@example.test',
      'To: a@example.test',
      'Cc: c@example.test',
      'Subject: Subject line',
      'In-Reply-To: <orig@example.test>',
      'The whole body',
      e.expiresAt,
      e.sha256,
    ]) {
      expect(shown).toContain(part);
    }
    expect(d.prompts).toHaveLength(1);
    // compact summary right above the prompt
    for (const part of [
      'From: user@example.test',
      'To: a@example.test',
      'Cc: c@example.test',
      'Subject: Subject line',
      `Body: ${req.body.length} characters`,
      `Expires: ${e.expiresAt}`,
    ]) {
      expect(d.prompts[0]).toContain(part);
    }
    expect(d.prompts[0]!.endsWith('Type yes to send: ')).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(saveSentCopy).toHaveBeenCalledTimes(1);
    expect(outbox.get(e.id).status).toBe('sent');
  });

  it.each(['no', 'y', 'Yes', 'YES', '', 'yes please', 'ye'])('answer %j does NOT send', async (answer) => {
    const e = outbox.create(req);
    const io = captureIo();
    expect(await runOutbox(['approve', e.id], 'en', io, deps(answer))).toBe(1);
    expect(send).not.toHaveBeenCalled();
    expect(outbox.get(e.id).status).toBe('pending');
  });

  it('tolerates surrounding whitespace / newline around yes', async () => {
    const e = outbox.create(req);
    expect(await runOutbox(['approve', e.id], 'cs', captureIo(), deps('yes\n'))).toBe(0);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('refuses a tampered entry without prompting or sending', async () => {
    const e = outbox.create(req);
    const file = join(root, 'outbox', `${e.id}.json`);
    const json = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    json['to'] = ['evil@example.test'];
    writeFileSync(file, JSON.stringify(json));
    const d = deps('yes');
    await expect(runOutbox(['approve', e.id], 'en', captureIo(), d)).rejects.toThrowError(/hash mismatch/);
    expect(d.prompts).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses an expired entry', async () => {
    const e = outbox.create(req);
    clock = new Date('2026-12-10T00:00:00Z');
    const d = deps('yes');
    await expect(runOutbox(['approve', e.id], 'en', captureIo(), d)).rejects.toThrowError(/expired/);
    expect(send).not.toHaveBeenCalled();
  });

  it('a second approval of a sent entry is refused (sent exactly once)', async () => {
    const e = outbox.create(req);
    await runOutbox(['approve', e.id], 'en', captureIo(), deps('yes'));
    await expect(runOutbox(['approve', e.id], 'en', captureIo(), deps('yes'))).rejects.toThrowError(
      /not pending/,
    );
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('outbox approve: human-only approval (H2)', () => {
  it('refuses when stdin/stderr are not terminals (echo yes | mpw-ai outbox approve): nothing is sent, nothing is asked', async () => {
    const e = outbox.create(req);
    const ask = vi.fn(async () => 'yes');
    const d: OutboxCliDeps = { ...deps('yes'), terminal: { isInteractive: () => false, ask } };
    await expect(runOutbox(['approve', e.id], 'en', captureIo(), d)).rejects.toMatchObject({
      name: 'UsageError',
      key: 'outbox.needs_tty',
    });
    expect(ask).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(saveSentCopy).not.toHaveBeenCalled();
    expect(outbox.get(e.id).status).toBe('pending');
  });

  it('the default terminal is not interactive when stdin is a pipe', () => {
    const original = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    try {
      expect(systemTerminal().isInteractive()).toBe(false);
    } finally {
      if (original) Object.defineProperty(process.stdin, 'isTTY', original);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
  });

  it('the default terminal is not interactive when only stderr is a terminal', () => {
    const inDesc = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    const errDesc = Object.getOwnPropertyDescriptor(process.stderr, 'isTTY');
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    Object.defineProperty(process.stderr, 'isTTY', { value: true, configurable: true });
    try {
      expect(systemTerminal().isInteractive()).toBe(false);
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
      Object.defineProperty(process.stderr, 'isTTY', { value: false, configurable: true });
      expect(systemTerminal().isInteractive()).toBe(false);
      Object.defineProperty(process.stderr, 'isTTY', { value: true, configurable: true });
      expect(systemTerminal().isInteractive()).toBe(true);
    } finally {
      for (const [stream, desc] of [
        [process.stdin, inDesc],
        [process.stderr, errDesc],
      ] as const) {
        if (desc) Object.defineProperty(stream, 'isTTY', desc);
        else delete (stream as { isTTY?: boolean }).isTTY;
      }
    }
  });
});

describe('outbox approve: what the human sees (L2)', () => {
  it('truncates a long body at 4000 characters with a note, and `show` prints all of it', async () => {
    const body = 'x'.repeat(APPROVAL_BODY_CHARS) + 'TAIL-' + 'y'.repeat(95);
    const e = outbox.create({ ...req, body });
    const io = captureIo();
    const d = deps('no');
    await runOutbox(['approve', e.id], 'en', io, d);
    const shown = io.stdout.join('\n');
    expect(shown).not.toContain('TAIL-');
    expect(shown).toContain('(100 more characters not shown — use `mpw-ai outbox show ' + e.id + '`)');
    expect(d.prompts[0]).toContain('Body: 4100 characters');
    const full = captureIo();
    await runOutbox(['show', e.id], 'en', full, d);
    expect(full.stdout.join('\n')).toContain('TAIL-');
  });

  it('prints the compact summary in Czech as well', async () => {
    const e = outbox.create(req);
    const d = deps('no');
    await runOutbox(['approve', e.id], 'cs', captureIo(), d);
    expect(d.prompts[0]).toContain('Tělo: 14 znaků');
    expect(d.prompts[0]!.endsWith('Pro odeslání napište yes: ')).toBe(true);
  });
});

describe('outbox approve: current account policy (L4)', () => {
  it('refuses when the entry sender is not the account address', async () => {
    const e = outbox.create({ ...req, from: 'ceo@example.test' });
    const d = deps('yes');
    await expect(runOutbox(['approve', e.id], 'en', captureIo(), d)).rejects.toThrowError(/sender/);
    expect(d.prompts).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses a recipient that the current allowedRecipientDomains no longer permit', async () => {
    const e = outbox.create(req);
    const d = {
      ...deps('yes'),
      account: { email: 'user@example.test', allowedRecipientDomains: ['other.test'] },
    };
    await expect(runOutbox(['approve', e.id], 'en', captureIo(), d)).rejects.toThrowError(
      /allowedRecipientDomains/,
    );
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses when the current maxRecipients limit is lower than the entry', async () => {
    const e = outbox.create(req); // to + cc = 2 recipients
    const d = { ...deps('yes'), limits: { ...DEFAULT_LIMITS, maxRecipients: 1 } };
    await expect(runOutbox(['approve', e.id], 'en', captureIo(), d)).rejects.toThrowError(
      /Too many recipients/,
    );
    expect(send).not.toHaveBeenCalled();
  });
});

describe('outbox list / show / reject', () => {
  it('list: empty and filled', async () => {
    const empty = captureIo();
    await runOutbox(['list'], 'en', empty, deps(''));
    expect(empty.stdout.join()).toMatch(/empty/);
    const e = outbox.create(req);
    const io = captureIo();
    await runOutbox(['list'], 'en', io, deps(''));
    expect(io.stdout[0]).toContain(e.id);
    expect(io.stdout[0]).toContain('pending');
  });

  it('show prints the entry', async () => {
    const e = outbox.create(req);
    const io = captureIo();
    expect(await runOutbox(['show', e.id], 'cs', io, deps(''))).toBe(0);
    expect(io.stdout.join('\n')).toContain('The whole body');
  });

  it('reject marks the entry and audits without recipients', async () => {
    const e = outbox.create(req);
    const d = deps('');
    expect(await runOutbox(['reject', e.id], 'en', captureIo(), d)).toBe(0);
    expect(outbox.get(e.id).status).toBe('rejected');
    expect(JSON.stringify(d.audit?.entries)).not.toContain('a@example.test');
    await expect(runOutbox(['approve', e.id], 'en', captureIo(), deps('yes'))).rejects.toThrowError(
      /not pending/,
    );
  });

  it('usage errors', async () => {
    await expect(runOutbox([], 'en', captureIo(), deps(''))).rejects.toBeInstanceOf(UsageError);
    await expect(runOutbox(['approve'], 'en', captureIo(), deps(''))).rejects.toBeInstanceOf(UsageError);
    await expect(runOutbox(['explode', 'x'], 'en', captureIo(), deps(''))).rejects.toBeInstanceOf(UsageError);
  });
});

describe('visible (L3)', () => {
  it('shows every character the security layer strips as <U+XXXX>', () => {
    // soft fillers, Mongolian variation selector, combining grapheme joiner, Hangul filler, tag character,
    // variation selector supplement, invisible separators
    expect(visible('a\u3164b')).toBe('a<U+3164>b');
    expect(visible('a\u180Bb')).toBe('a<U+180B>b');
    expect(visible('a\u034Fb')).toBe('a<U+034F>b');
    expect(visible('a\u{E0041}b')).toBe('a<U+E0041>b');
    expect(visible('a\u{E0100}b')).toBe('a<U+E0100>b');
    expect(visible('a\u2063b\uFFA0')).toBe('a<U+2063>b<U+FFA0>');
    expect(visible('a\u2028b')).toBe('a<U+2028>b');
  });

  it('keeps ordinary text, diacritics and emoji untouched', () => {
    expect(visible('Dobrý den, příliš žluťoučký kůň 🙂')).toBe('Dobrý den, příliš žluťoučký kůň 🙂');
  });

  it('is used for all header fields of the approval view', async () => {
    const e = outbox.create({ ...req, subject: 'Hi\u3164there', to: ['a@example.test'] });
    const io = captureIo();
    await runOutbox(['show', e.id], 'en', io, deps(''));
    expect(io.stdout.join('\n')).toContain('Subject: Hi<U+3164>there');
  });
});

describe('visible', () => {
  it('shows terminal escapes and bidi / invisible characters instead of interpreting them', () => {
    expect(visible('a\u001b[31mred‮x​y')).toBe('a<U+001B>[31mred<U+202E>x<U+200B>y');
    expect(visible('line1\nline2\ttab')).toBe('line1\nline2\ttab');
  });
});
