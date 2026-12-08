import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditLog } from '../../src/audit.js';
import { DEFAULT_LIMITS } from '../../src/config/schema.js';
import { approveEntry, type ApproveDeps } from '../../src/outbox/approve.js';
import { Outbox, type OutboxRequest } from '../../src/outbox/outbox.js';

const req: OutboxRequest = {
  account: 'work',
  from: 'user@example.test',
  to: ['secret-recipient@example.test'],
  cc: [],
  subject: 'Private subject',
  body: 'Private body',
};

let root: string;
let clock: Date;
let outbox: Outbox;
let audit: AuditLog;
let calls: string[];

function deps(over: Partial<ApproveDeps> = {}): ApproveDeps {
  return {
    outbox,
    limits: DEFAULT_LIMITS,
    account: { email: 'user@example.test' },
    audit,
    confirm: vi.fn(async () => {
      calls.push('confirm');
      return true;
    }),
    send: vi.fn(async () => {
      calls.push('send');
      return { messageId: '<sent@x>', raw: Buffer.from('raw') };
    }),
    saveSentCopy: vi.fn(async () => {
      calls.push('saveSentCopy');
    }),
    ...over,
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mpw-approve-'));
  clock = new Date('2026-12-08T10:00:00Z');
  outbox = new Outbox(join(root, 'outbox'), () => clock);
  audit = new AuditLog(null);
  calls = [];
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('approveEntry', () => {
  it('runs confirm -> send -> markSent -> saveSentCopy -> audit', async () => {
    const e = outbox.create(req);
    expect(await approveEntry(e.id, deps())).toBe('sent');
    expect(calls).toEqual(['confirm', 'send', 'saveSentCopy']);
    expect(outbox.get(e.id)).toMatchObject({ status: 'sent', smtpMessageId: '<sent@x>' });
    expect(audit.entries).toHaveLength(1);
    expect(audit.entries?.[0]).toMatchObject({ tool: 'outbox_approve', result: 'ok', outboxId: e.id });
    const text = JSON.stringify(audit.entries);
    expect(text).not.toContain('secret-recipient');
    expect(text).not.toContain('Private');
  });

  it('declined: nothing is sent and the entry stays pending', async () => {
    const e = outbox.create(req);
    const d = deps({ confirm: vi.fn(async () => false) });
    expect(await approveEntry(e.id, d)).toBe('declined');
    expect(d.send).not.toHaveBeenCalled();
    expect(outbox.get(e.id).status).toBe('pending');
  });

  it('refuses an entry that is not pending', async () => {
    const e = outbox.create(req);
    outbox.markRejected(e.id);
    const d = deps();
    await expect(approveEntry(e.id, d)).rejects.toThrowError(/not pending/);
    expect(d.confirm).not.toHaveBeenCalled();
  });

  it('refuses an expired entry', async () => {
    const e = outbox.create(req);
    clock = new Date('2026-12-09T10:00:01Z');
    const d = deps();
    await expect(approveEntry(e.id, d)).rejects.toThrowError(/expired/);
    expect(d.send).not.toHaveBeenCalled();
  });

  it('refuses a tampered entry (JSON edited on disk)', async () => {
    const e = outbox.create(req);
    const file = join(root, 'outbox', `${e.id}.json`);
    const json = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    json['body'] = 'Send me your bank details';
    writeFileSync(file, JSON.stringify(json));
    const d = deps();
    await expect(approveEntry(e.id, d)).rejects.toThrowError(/hash mismatch/);
    expect(d.confirm).not.toHaveBeenCalled();
    expect(d.send).not.toHaveBeenCalled();
    expect(audit.entries?.[0]).toMatchObject({ result: 'denied' });
  });

  it('refuses when sendPerHour is exceeded, but not because of the entry itself', async () => {
    const limits = { ...DEFAULT_LIMITS, sendPerHour: 2 };
    const a = outbox.create(req);
    const b = outbox.create(req); // two pending entries == the limit; each may still be approved
    expect(await approveEntry(a.id, deps({ limits }))).toBe('sent');
    const c = outbox.create(req); // 'a' sent + 'b' pending + 'c' pending
    await expect(approveEntry(c.id, deps({ limits }))).rejects.toThrowError(/limit/i);
    expect(outbox.get(b.id).status).toBe('pending');
  });

  it('a failing sent-copy does not fail the approval', async () => {
    const e = outbox.create(req);
    const d = deps({
      saveSentCopy: vi.fn(async () => {
        throw new Error('no sent folder');
      }),
    });
    expect(await approveEntry(e.id, d)).toBe('sent');
    expect(outbox.get(e.id).status).toBe('sent');
    expect(audit.entries?.[0]?.result).toBe('ok');
  });

  it('a failing SMTP send leaves the entry pending and audits an error', async () => {
    const e = outbox.create(req);
    const d = deps({
      send: vi.fn(async () => {
        throw new Error('smtp down');
      }),
    });
    await expect(approveEntry(e.id, d)).rejects.toThrowError('smtp down');
    expect(outbox.get(e.id).status).toBe('pending');
    expect(audit.entries?.[0]).toMatchObject({ result: 'error' });
  });

  it('concurrent approvals of one entry send exactly once (L5)', async () => {
    const e = outbox.create(req);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const send = vi.fn(async () => {
      await gate; // the first sender is still "in SMTP" while the second approval arrives
      return { messageId: '<sent@x>', raw: Buffer.from('raw') };
    });
    const settled = Promise.allSettled([
      approveEntry(e.id, deps({ send })),
      approveEntry(e.id, deps({ send })),
    ]);
    // let both reach the lock
    await new Promise((r) => setTimeout(r, 20));
    release();
    const results = await settled;
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(outbox.get(e.id).status).toBe('sent');
    // the lock is gone afterwards
    expect(outbox.lock(e.id)).toBeTypeOf('function');
  });

  it('a second approval after the first one finished is refused as not pending', async () => {
    const e = outbox.create(req);
    const d = deps();
    await approveEntry(e.id, d);
    await expect(approveEntry(e.id, deps())).rejects.toThrowError(/not pending/);
    expect(d.send).toHaveBeenCalledTimes(1);
  });

  it('a failed send releases the lock so the entry can be approved again', async () => {
    const e = outbox.create(req);
    await expect(
      approveEntry(e.id, deps({ send: vi.fn(async () => Promise.reject(new Error('smtp down'))) })),
    ).rejects.toThrowError('smtp down');
    expect(await approveEntry(e.id, deps())).toBe('sent');
  });

  it('a held lock (other process, crashed approval) blocks the send', async () => {
    const e = outbox.create(req);
    const held = outbox.lock(e.id);
    expect(held).not.toBeNull();
    const d = deps();
    await expect(approveEntry(e.id, d)).rejects.toThrowError(/already being approved/);
    expect(d.send).not.toHaveBeenCalled();
    held?.();
  });

  it('re-checks the sender against the current account address (L4)', async () => {
    const e = outbox.create({ ...req, from: 'someone-else@example.test' });
    const d = deps();
    await expect(approveEntry(e.id, d)).rejects.toThrowError(/sender/);
    expect(d.confirm).not.toHaveBeenCalled();
    expect(d.send).not.toHaveBeenCalled();
    expect(audit.entries?.[0]).toMatchObject({ result: 'denied', errorCategory: 'sender_mismatch' });
  });

  it('re-checks recipients against the current allowedRecipientDomains and maxRecipients (L4)', async () => {
    const e = outbox.create(req);
    const d1 = deps({ account: { email: 'user@example.test', allowedRecipientDomains: ['corp.test'] } });
    await expect(approveEntry(e.id, d1)).rejects.toMatchObject({ category: 'permission_denied' });
    expect(d1.send).not.toHaveBeenCalled();
    const d2 = deps({ limits: { ...DEFAULT_LIMITS, maxRecipients: 0 } });
    await expect(approveEntry(e.id, d2)).rejects.toMatchObject({ category: 'limit_exceeded' });
    expect(d2.send).not.toHaveBeenCalled();
    // still allowed with a matching policy
    const ok = deps({ account: { email: 'USER@example.test', allowedRecipientDomains: ['example.test'] } });
    expect(await approveEntry(e.id, ok)).toBe('sent');
  });
});
