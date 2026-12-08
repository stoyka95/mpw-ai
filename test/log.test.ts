import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { log } from '../src/log.js';

describe('log', () => {
  let stderr: ReturnType<typeof vi.spyOn>;
  let stdout: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  const written = (): string => stderr.mock.calls.map((c: unknown[]) => String(c[0])).join('');

  it('writes only to stderr, in the documented format', () => {
    log.info('hello', { a: 1 });
    expect(stdout).not.toHaveBeenCalled();
    expect(written()).toBe('[mpw-ai] INFO hello {"a":1}\n');
  });

  it('redacts secret-like meta keys, also when nested', () => {
    log.warn('x', {
      password: 'not-a-real-password',
      passwordEnv: 'MPW_PASSWORD',
      apiToken: 't',
      Authorization: 'Bearer x',
      client_secret: 's',
      nested: { userPass: 'p', ok: 'visible' },
      list: [{ token: 'abc' }],
    });
    const out = written();
    expect(out).not.toContain('not-a-real-password');
    expect(out).not.toContain('Bearer');
    expect(out).not.toContain('abc');
    expect(out).toContain('visible');
    expect(out).toContain('[redacted]');
    expect(stdout).not.toHaveBeenCalled();
  });

  it('honours MPW_LOG_LEVEL', () => {
    log.debug('hidden');
    expect(written()).toBe('');
    vi.stubEnv('MPW_LOG_LEVEL', 'debug');
    log.debug('shown');
    expect(written()).toContain('DEBUG shown');
    vi.stubEnv('MPW_LOG_LEVEL', 'error');
    stderr.mockClear();
    log.warn('hidden too');
    log.error('boom');
    expect(written()).toBe('[mpw-ai] ERROR boom\n');
  });

  it('survives unserialisable meta', () => {
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    expect(() => log.info('c', circular)).not.toThrow();
    expect(written()).toContain('INFO c');
  });
});
