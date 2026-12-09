import { describe, expect, it } from 'vitest';
import {
  configFileSchema,
  DEFAULT_LIMITS,
  INSECURE_TLS_MESSAGE,
  PERMISSIONS,
  PLAIN_PASSWORD_MESSAGE,
} from '../../src/config/schema.js';

const minimal = {
  accounts: { work: { email: 'user@example.test', auth: { passwordEnv: 'MPW_PASSWORD' } } },
};

function issues(input: unknown): { path: string; message: string }[] {
  const r = configFileSchema.safeParse(input);
  if (r.success) return [];
  return r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
}

describe('configFileSchema defaults', () => {
  it('applies safe defaults', () => {
    const cfg = configFileSchema.parse(minimal);
    const acc = cfg.accounts['work']!;
    expect(acc.permissions).toEqual(['read']);
    expect(acc.folders).toEqual({ allow: ['*'], deny: [] });
    expect(acc.insecureTls).toBe(false);
    expect(acc.username).toBeUndefined();
    expect(cfg.limits).toEqual(DEFAULT_LIMITS);
  });

  it('DEFAULT_LIMITS values', () => {
    expect(DEFAULT_LIMITS).toEqual({
      searchMax: 50,
      bodyMaxChars: 20000,
      sendPerHour: 10,
      maxRecipients: 5,
      toolCallsPerMinute: 60,
    });
  });

  it('read is always implied and permissions are normalised', () => {
    const cfg = configFileSchema.parse({
      accounts: {
        a: { ...minimal.accounts.work, permissions: ['send', 'draft', 'draft'] },
        b: { ...minimal.accounts.work, permissions: [] },
      },
    });
    expect(cfg.accounts['a']!.permissions).toEqual(['read', 'draft', 'send']);
    expect(cfg.accounts['b']!.permissions).toEqual(['read']);
    expect(PERMISSIONS).toEqual(['read', 'draft', 'organize', 'trash', 'send']);
  });

  it('merges partial limits with defaults', () => {
    const cfg = configFileSchema.parse({ ...minimal, limits: { sendPerHour: 3 } });
    expect(cfg.limits).toEqual({ ...DEFAULT_LIMITS, sendPerHour: 3 });
  });

  it('accepts manual endpoints, commands and recipient domains', () => {
    const cfg = configFileSchema.parse({
      accounts: {
        work: {
          email: 'user@example.test',
          username: 'user',
          provider: 'hukot',
          imap: { host: 'imap.example.test', port: 993, security: 'tls' },
          smtp: { port: 587 },
          auth: { passwordCommand: ['pass', 'show', 'mail'] },
          allowedRecipientDomains: ['Example.Test'],
        },
      },
    });
    const acc = cfg.accounts['work']!;
    expect(acc.imap).toEqual({ host: 'imap.example.test', port: 993, security: 'tls' });
    expect(acc.allowedRecipientDomains).toEqual(['example.test']);
    expect(acc.auth.passwordCommand).toEqual(['pass', 'show', 'mail']);
  });
});

describe('configFileSchema rejections', () => {
  it('rejects a plain password in auth with the exact message', () => {
    const found = issues({
      accounts: { work: { email: 'user@example.test', auth: { password: 'not-a-real-password' } } },
    });
    expect(found).toContainEqual({
      path: 'accounts.work.auth.password',
      message:
        'Plain-text passwords are not supported in config files. Use auth.passwordEnv or auth.passwordCommand.',
    });
    expect(PLAIN_PASSWORD_MESSAGE).toBe(
      'Plain-text passwords are not supported in config files. Use auth.passwordEnv or auth.passwordCommand.',
    );
  });

  it('rejects a password key anywhere in an account (any case, nested)', () => {
    for (const account of [
      { email: 'user@example.test', password: 'x', auth: { passwordEnv: 'P' } },
      { email: 'user@example.test', auth: { passwordEnv: 'P' }, imap: { Password: 'x' } },
      { email: 'user@example.test', auth: { passwordEnv: 'P' }, smtp: { extra: { password: 'x' } } },
    ]) {
      const found = issues({ accounts: { work: account } });
      expect(found.some((i) => i.message === PLAIN_PASSWORD_MESSAGE)).toBe(true);
    }
  });

  it('requires exactly one of passwordEnv / passwordCommand', () => {
    expect(issues({ accounts: { w: { email: 'user@example.test', auth: {} } } }).length).toBeGreaterThan(0);
    expect(
      issues({
        accounts: { w: { email: 'user@example.test', auth: { passwordEnv: 'A', passwordCommand: 'b' } } },
      }).length,
    ).toBeGreaterThan(0);
    expect(issues({ accounts: { w: { email: 'user@example.test' } } }).length).toBeGreaterThan(0);
  });

  it.each([
    ['unknown permission', { permissions: ['read', 'delete'] }],
    ['bad port', { imap: { port: 70000 } }],
    ['bad security', { imap: { security: 'plain' } }],
    ['unknown key (typo)', { permisions: ['send'] }],
    ['empty command array', { auth: { passwordCommand: [] } }],
  ])('rejects %s', (_name, patch) => {
    const account = { email: 'user@example.test', auth: { passwordEnv: 'P' }, ...patch };
    expect(issues({ accounts: { w: account } }).length).toBeGreaterThan(0);
  });

  it('rejects an invalid e-mail, no accounts, non-positive limits', () => {
    expect(issues({ accounts: { w: { email: 'nope', auth: { passwordEnv: 'P' } } } }).length).toBeGreaterThan(
      0,
    );
    expect(issues({ accounts: {} }).length).toBeGreaterThan(0);
    expect(issues({ ...minimal, limits: { searchMax: 0 } }).length).toBeGreaterThan(0);
    expect(issues({}).length).toBeGreaterThan(0);
  });

  it('reports the full issue path for the loader to format', () => {
    const found = issues({ accounts: { work: { email: 'user@example.test', auth: {} } } });
    expect(found.some((i) => i.path === 'accounts.work.auth')).toBe(true);
  });
});

describe('insecureTls requires pinned hosts (M5)', () => {
  const acc = (extra: Record<string, unknown>): unknown => ({
    accounts: { work: { email: 'user@example.test', auth: { passwordEnv: 'X' }, ...extra } },
  });

  it('rejects insecureTls: true without imap.host', () => {
    const i = issues(acc({ insecureTls: true }));
    expect(i).toHaveLength(1);
    expect(i[0]?.path).toBe('accounts.work.insecureTls');
    expect(i[0]?.message).toBe(INSECURE_TLS_MESSAGE);
    expect(i[0]?.message).toMatch(/imap\.host/);
    expect(issues(acc({ insecureTls: true, imap: { port: 993 } }))).toHaveLength(1);
  });

  it('accepts insecureTls: true with imap.host for read-only accounts', () => {
    expect(issues(acc({ insecureTls: true, imap: { host: 'mail.internal.test' } }))).toEqual([]);
    expect(
      issues(acc({ insecureTls: true, imap: { host: 'mail.internal.test' }, permissions: ['draft'] })),
    ).toEqual([]);
  });

  it('with the send permission smtp.host is required too', () => {
    const base = { insecureTls: true, imap: { host: 'mail.internal.test' }, permissions: ['read', 'send'] };
    const i = issues(acc(base));
    expect(i).toHaveLength(1);
    expect(i[0]?.message).toMatch(/smtp\.host/);
    expect(issues(acc({ ...base, smtp: { host: 'smtp.internal.test' } }))).toEqual([]);
  });

  it('insecureTls false/absent never needs hosts', () => {
    expect(issues(acc({}))).toEqual([]);
    expect(issues(acc({ insecureTls: false, permissions: ['send'] }))).toEqual([]);
  });
});

describe('trustedAuthservIds', () => {
  const acc = (v: unknown): unknown => ({
    accounts: { work: { email: 'user@example.test', auth: { passwordEnv: 'X' }, trustedAuthservIds: v } },
  });

  it('is optional, lowercased and validated as host names', () => {
    const cfg = configFileSchema.parse(acc([' MX.Example.Test ', 'example.test']));
    expect(cfg.accounts['work']?.trustedAuthservIds).toEqual(['mx.example.test', 'example.test']);
    expect(configFileSchema.parse(minimal).accounts['work']?.trustedAuthservIds).toBeUndefined();
    expect(issues(acc(['bad host']))).toHaveLength(1);
    expect(issues(acc(['a'.repeat(101)]))).toHaveLength(1);
    expect(issues(acc('example.test'))).toHaveLength(1);
  });
});

describe('folders.special overrides', () => {
  const withSpecial = (special: unknown): unknown => ({
    accounts: {
      work: { email: 'user@example.test', auth: { passwordEnv: 'X' }, folders: { special } },
    },
  });

  it('accepts explicit special folder paths and keeps allow/deny defaults', () => {
    const acc = configFileSchema.parse(withSpecial({ sent: 'Odeslane', trash: ' Kos ' })).accounts['work']!;
    expect(acc.folders.special).toEqual({ sent: 'Odeslane', trash: 'Kos' });
    expect(acc.folders.allow).toEqual(['*']);
  });

  it('is strict: unknown roles and empty paths are rejected', () => {
    expect(issues(withSpecial({ outbox: 'X' })).length).toBeGreaterThan(0);
    expect(issues(withSpecial({ sent: '' })).length).toBeGreaterThan(0);
  });

  it('absent by default', () => {
    expect(configFileSchema.parse(minimal).accounts['work']?.folders.special).toBeUndefined();
  });
});
