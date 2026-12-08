import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, chmodSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditLog } from '../src/audit.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mpw-audit-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const fixedNow = (): Date => new Date('2026-12-08T10:00:00.000Z');

describe('AuditLog', () => {
  it('keeps entries in memory when the path is null and writes no file', () => {
    const log = new AuditLog(null, fixedNow);
    log.write({ tool: 'get_message', account: 'main', messageIds: ['m1.x'], result: 'ok' });
    expect(log.entries).toEqual([
      {
        ts: '2026-12-08T10:00:00.000Z',
        tool: 'get_message',
        account: 'main',
        messageIds: ['m1.x'],
        result: 'ok',
      },
    ]);
  });

  it('has no in-memory entries when writing to a file', () => {
    expect(new AuditLog(join(dir, 'a.jsonl')).entries).toBeUndefined();
  });

  it('appends one JSON line per entry, creating the directory with mode 0700 and the file with 0600', () => {
    const path = join(dir, 'state', 'nested', 'audit.jsonl');
    const log = new AuditLog(path, fixedNow);
    log.write({ tool: 'search_messages', account: 'main', result: 'ok' });
    log.write({
      tool: 'request_send',
      account: 'main',
      result: 'error',
      errorCategory: 'limit_exceeded',
      outboxId: 'ob1',
    });
    const lines = readFileSync(path, 'utf8').trimEnd().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0] ?? '')).toEqual({
      ts: '2026-12-08T10:00:00.000Z',
      tool: 'search_messages',
      account: 'main',
      result: 'ok',
    });
    expect(JSON.parse(lines[1] ?? '')).toMatchObject({
      errorCategory: 'limit_exceeded',
      outboxId: 'ob1',
      result: 'error',
    });
    if (process.platform !== 'win32') {
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, 'state', 'nested')).mode & 0o777).toBe(0o700);
    }
  });

  it('tightens the permissions of an existing, too-open file on the first write', () => {
    if (process.platform === 'win32') return;
    const path = join(dir, 'audit.jsonl');
    writeFileSync(path, '');
    chmodSync(path, 0o644);
    new AuditLog(path).write({ tool: 't', result: 'ok' });
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it('never writes subjects, bodies or recipients, even when passed as extra keys', () => {
    const path = join(dir, 'audit.jsonl');
    const log = new AuditLog(path, fixedNow);
    const memory = new AuditLog(null, fixedNow);
    const evil = {
      tool: 'request_send',
      account: 'main',
      result: 'ok',
      subject: 'TOP SECRET SUBJECT',
      body: 'TOP SECRET BODY',
      to: ['victim@example.test'],
      cc: ['cc@example.test'],
      recipients: ['r@example.test'],
      from: 'me@example.test',
      messageIds: ['m1.abc', 42, { subject: 'nested SECRET' }],
      outboxId: 'ob1',
      nested: { subject: 'x' },
    };
    log.write(evil as never);
    memory.write(evil as never);
    const text = readFileSync(path, 'utf8');
    for (const secret of ['SECRET', 'victim@', 'cc@example', 'r@example', 'me@example', 'nested']) {
      expect(text).not.toContain(secret);
      expect(JSON.stringify(memory.entries)).not.toContain(secret);
    }
    expect(Object.keys(JSON.parse(text.trim()) as object).sort()).toEqual(
      ['account', 'messageIds', 'outboxId', 'result', 'tool', 'ts'].sort(),
    );
    expect(memory.entries?.[0]?.messageIds).toEqual(['m1.abc']);
  });

  it('keeps every entry on a single line even with newlines in values, and truncates long values', () => {
    const path = join(dir, 'audit.jsonl');
    const log = new AuditLog(path);
    log.write({ tool: 'a\nb', account: 'x'.repeat(1000), result: 'ok' });
    const lines = readFileSync(path, 'utf8').trimEnd().split('\n');
    expect(lines).toHaveLength(1);
    const e = JSON.parse(lines[0] ?? '') as { tool: string; account: string };
    expect(e.tool).toBe('a\nb');
    expect(e.account).toHaveLength(200);
  });

  it('normalises an invalid result to "error"', () => {
    const log = new AuditLog(null);
    log.write({ tool: 't', result: 'weird' as never });
    expect(log.entries?.[0]?.result).toBe('error');
  });

  it('never throws and warns only once when the file cannot be written', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    // The parent "directory" is a regular file, so mkdir/append fail.
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'x');
    const log = new AuditLog(join(blocker, 'sub', 'audit.jsonl'));
    expect(() => {
      log.write({ tool: 'a', result: 'ok' });
      log.write({ tool: 'b', result: 'ok' });
      log.write({ tool: 'c', result: 'ok' });
    }).not.toThrow();
    const warnings = stderr.mock.calls.filter((c) => String(c[0]).includes('audit log write failed'));
    expect(warnings).toHaveLength(1);
    expect(existsSync(join(blocker, 'sub'))).toBe(false);
  });
});
