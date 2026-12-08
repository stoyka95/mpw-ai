import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MpwError } from '../../src/errors.js';
import { Outbox, hashRequest, type OutboxRequest } from '../../src/outbox/outbox.js';

const req: OutboxRequest = {
  account: 'work',
  from: 'user@example.test',
  to: ['a@example.test'],
  cc: [],
  subject: 'Hello',
  body: 'Body text',
};

let dir: string;
let clock: Date;
const now = (): Date => clock;

beforeEach(() => {
  dir = join(mkdtempSync(join(tmpdir(), 'mpw-outbox-')), 'outbox');
  clock = new Date('2026-12-08T10:00:00Z');
});
afterEach(() => rmSync(join(dir, '..'), { recursive: true, force: true }));

describe('Outbox', () => {
  it('creates a pending entry with 0600 file, 0700 dir, 24 h expiry and hash', () => {
    const ob = new Outbox(dir, now);
    const e = ob.create(req);
    expect(e.id).toMatch(/^ob_[0-9a-f]{12}$/);
    expect(e.status).toBe('pending');
    expect(e.expiresAt).toBe('2026-12-09T10:00:00.000Z');
    expect(e.sha256).toBe(hashRequest(req));
    if (process.platform !== 'win32') {
      expect(statSync(join(dir, `${e.id}.json`)).mode & 0o777).toBe(0o600);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    }
    expect(ob.get(e.id)).toEqual(e);
  });

  it('hash covers every sendable field, including inReplyTo', () => {
    const base = hashRequest(req);
    expect(hashRequest({ ...req, to: ['b@example.test'] })).not.toBe(base);
    expect(hashRequest({ ...req, cc: ['b@example.test'] })).not.toBe(base);
    expect(hashRequest({ ...req, body: 'x' })).not.toBe(base);
    expect(hashRequest({ ...req, subject: 'x' })).not.toBe(base);
    expect(hashRequest({ ...req, inReplyTo: '<id@x>' })).not.toBe(base);
  });

  it('rejects ids that are not ob_ + 12 hex (no path traversal)', () => {
    const ob = new Outbox(dir, now);
    for (const bad of ['../../etc/passwd', 'ob_../x', 'ob_0123456789ABCD', 'ob_short', '']) {
      expect(() => ob.get(bad)).toThrow(MpwError);
    }
    expect(() => ob.get('ob_000000000000')).toThrowError(/not found/i);
  });

  it('detects tampering by editing the JSON file', () => {
    const ob = new Outbox(dir, now);
    const e = ob.create(req);
    expect(ob.verify(ob.get(e.id))).toBe(true);
    const file = join(dir, `${e.id}.json`);
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    raw['to'] = ['evil@example.test'];
    writeFileSync(file, JSON.stringify(raw));
    expect(ob.verify(ob.get(e.id))).toBe(false);
  });

  it('expires after 24 h', () => {
    const ob = new Outbox(dir, now);
    const e = ob.create(req);
    expect(ob.isExpired(e)).toBe(false);
    clock = new Date('2026-12-09T10:00:00Z');
    expect(ob.isExpired(e)).toBe(true);
  });

  it('lists newest first and marks sent / rejected', () => {
    const ob = new Outbox(dir, now);
    const a = ob.create(req);
    clock = new Date('2026-12-08T10:05:00Z');
    const b = ob.create({ ...req, subject: 'Second' });
    expect(ob.list().map((x) => x.id)).toEqual([b.id, a.id]);
    ob.markSent(a.id, '<m@x>');
    ob.markRejected(b.id);
    expect(ob.get(a.id)).toMatchObject({ status: 'sent', smtpMessageId: '<m@x>' });
    expect(ob.get(b.id).status).toBe('rejected');
    expect(ob.verify(ob.get(a.id))).toBe(true);
  });

  it('sentInLastHour counts recent sent and pending entries per account', () => {
    const ob = new Outbox(dir, now);
    const a = ob.create(req);
    ob.create(req);
    ob.create({ ...req, account: 'other' });
    expect(ob.sentInLastHour('work')).toBe(2);
    expect(ob.sentInLastHour('work', a.id)).toBe(1);
    ob.markSent(a.id, '<m@x>');
    clock = new Date('2026-12-08T11:30:00Z');
    expect(ob.sentInLastHour('work')).toBe(0);
  });

  it('list is empty for a missing directory', () => {
    expect(new Outbox(join(dir, 'nope'), now).list()).toEqual([]);
  });
});
