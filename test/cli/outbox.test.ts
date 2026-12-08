import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditLog } from '../../src/audit.js';
import { runOutbox, visible, type OutboxCliDeps } from '../../src/cli/outbox.js';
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
    send: send as unknown as NonNullable<OutboxCliDeps['send']>,
    saveSentCopy: saveSentCopy as unknown as NonNullable<OutboxCliDeps['saveSentCopy']>,
    readAnswer: async (p) => {
      prompts.push(p);
      return answer;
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
    expect(d.prompts).toEqual(['Type yes to send: ']);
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

describe('visible', () => {
  it('shows terminal escapes and bidi / invisible characters instead of interpreting them', () => {
    expect(visible('a\u001b[31mred‮x​y')).toBe('a<U+001B>[31mred<U+202E>x<U+200B>y');
    expect(visible('line1\nline2\ttab')).toBe('line1\nline2\ttab');
  });
});
