import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeBackend } from '../../src/backend/fake.js';
import { DEFAULT_LIMITS } from '../../src/config/schema.js';
import { buildContext } from '../../src/context.js';
import { makeAccount } from './helpers.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function config() {
  return {
    accounts: { a: makeAccount(), b: makeAccount(['draft']) },
    limits: { ...DEFAULT_LIMITS, toolCallsPerMinute: 2 },
    source: 'env' as const,
  };
}

async function build(factory: Parameters<typeof buildContext>[0]['backendFactory']) {
  const dir = mkdtempSync(join(tmpdir(), 'mpw-ctx-'));
  dirs.push(dir);
  return buildContext({ config: config(), backendFactory: factory, outboxDir: dir, auditPath: null });
}

describe('buildContext', () => {
  it('caches one backend per account and creates it lazily', async () => {
    const factory = vi.fn(async (id: string) => new FakeBackend({ accountId: id, folders: [] }));
    const ctx = await build(factory);
    expect(factory).not.toHaveBeenCalled();
    const [a1, a2, b] = await Promise.all([ctx.getBackend('a'), ctx.getBackend('a'), ctx.getBackend('b')]);
    expect(a1).toBe(a2);
    expect(a1).not.toBe(b);
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it('knows its accounts and rejects unknown ones, also prototype keys', async () => {
    const ctx = await build(async (id) => new FakeBackend({ accountId: id, folders: [] }));
    expect(ctx.defaultAccountId()).toBe('a');
    expect(ctx.account('b').permissions).toContain('draft');
    for (const bad of ['zzz', '__proto__', 'constructor']) {
      expect(() => ctx.account(bad)).toThrowError(expect.objectContaining({ category: 'not_found' }));
    }
    await expect(ctx.getBackend('zzz')).rejects.toMatchObject({ category: 'not_found' });
  });

  it('does not cache a failed backend creation', async () => {
    let n = 0;
    const ctx = await build(async (id) => {
      if (n++ === 0) throw new Error('dns down');
      return new FakeBackend({ accountId: id, folders: [] });
    });
    await expect(ctx.getBackend('a')).rejects.toThrow('dns down');
    await expect(ctx.getBackend('a')).resolves.toBeInstanceOf(FakeBackend);
  });

  it('closeAll closes every opened backend and tolerates failures', async () => {
    const backends: FakeBackend[] = [];
    const ctx = await build(async (id) => {
      const b = new FakeBackend({ accountId: id, folders: [] });
      backends.push(b);
      return b;
    });
    await ctx.getBackend('a');
    await ctx.getBackend('b');
    backends[1]!.close = () => Promise.reject(new Error('already closed'));
    await ctx.closeAll?.();
    expect(backends[0]!.calls.map((c) => c.method)).toContain('close');
    await ctx.closeAll?.(); // second call is a no-op
  });

  it('wires a per-account rate limiter from limits.toolCallsPerMinute', async () => {
    const ctx = await build(async (id) => new FakeBackend({ accountId: id, folders: [] }));
    ctx.rateLimiter.check('a');
    ctx.rateLimiter.check('a');
    expect(() => ctx.rateLimiter.check('a')).toThrowError(
      expect.objectContaining({ category: 'rate_limited' }),
    );
    expect(() => ctx.rateLimiter.check('b')).not.toThrow();
  });

  it('provides a real outbox and an in-memory audit log when auditPath is null', async () => {
    const ctx = await build(async (id) => new FakeBackend({ accountId: id, folders: [] }));
    const entry = ctx.outbox.create({
      account: 'a',
      from: 'user@example.test',
      to: ['x@example.test'],
      cc: [],
      subject: 's',
      body: 'b',
    });
    expect(entry.id).toMatch(/^ob_/);
    expect(ctx.outbox.sentInLastHour('a')).toBe(1);
    ctx.audit.write({ tool: 't', result: 'ok' });
  });
});
