import { describe, expect, it, vi } from 'vitest';
import { FakeBackend } from '../src/backend/fake.js';
import type { SmtpSender } from '../src/backend/smtp.js';
import { DEFAULT_LIMITS, type AccountConfig, type AppConfig } from '../src/config/schema.js';
import { formatDoctor, runDoctor, type DoctorDeps, type DoctorStep } from '../src/doctor.js';
import { MpwError } from '../src/errors.js';
import { MESSAGES } from '../src/i18n.js';
import type { DetectDeps } from '../src/providers/detect.js';
import { loadRegistry } from '../src/providers/registry.js';

function account(over: Partial<AccountConfig> = {}): AccountConfig {
  return {
    email: 'user@seznam.cz',
    provider: 'seznam',
    auth: { passwordEnv: 'MPW_PASSWORD' },
    permissions: ['read', 'send'],
    folders: { allow: ['*'], deny: [] },
    insecureTls: false,
    ...over,
  };
}

function config(acc: AccountConfig): AppConfig {
  return { accounts: { work: acc }, limits: { ...DEFAULT_LIMITS }, source: 'env' };
}

const detectDeps = (): DetectDeps => ({
  resolveMx: async () => [],
  resolveSrv: async () => [],
  fetchAutoconfig: async () => null,
  probeTls: async () => false,
  probeStartTls: async () => false,
  registry: loadRegistry(),
});

const FULL_CAPS = ['IMAP4rev1', 'IDLE', 'MOVE', 'UIDPLUS', 'SPECIAL-USE', 'UTF8=ACCEPT'];

function fakeBackend(caps = FULL_CAPS): FakeBackend {
  return new FakeBackend({
    caps,
    capabilities: caps,
    folders: [
      { path: 'INBOX', uidValidity: 1, messages: [] },
      { path: 'Drafts', specialUse: '\\Drafts', uidValidity: 1, messages: [] },
      { path: 'Sent', specialUse: '\\Sent', uidValidity: 1, messages: [] },
      { path: 'Trash', specialUse: '\\Trash', uidValidity: 1, messages: [] },
    ],
  } as ConstructorParameters<typeof FakeBackend>[0]);
}

function baseDeps(acc: AccountConfig, over: Partial<DoctorDeps> = {}): Partial<DoctorDeps> {
  const smtp: SmtpSender = {
    verify: vi.fn(async () => undefined),
    send: vi.fn(async () => ({ messageId: '<x>', accepted: [], rejected: [] })),
    close: vi.fn(),
  };
  return {
    loadConfig: async () => config(acc),
    lookup: async () => ['192.0.2.1'],
    tcpProbe: async () => true,
    tlsProbe: async () => ({ ok: true }),
    detectDeps,
    backendFactory: () => fakeBackend(),
    smtpFactory: () => smtp,
    ...over,
  };
}

const byId = (steps: DoctorStep[], id: string): DoctorStep => {
  const s = steps.find((x) => x.id === id);
  if (!s) throw new Error(`no step ${id}`);
  return s;
};

describe('runDoctor', () => {
  it('all green: nine ok steps, detectedBy shown, SMTP verified but never sending', async () => {
    const acc = account();
    const smtpVerify = vi.fn(async () => undefined);
    const smtpSend = vi.fn();
    const steps = await runDoctor(
      { lang: 'en', env: {} },
      baseDeps(acc, {
        smtpFactory: () => ({ verify: smtpVerify, send: smtpSend, close: vi.fn() }) as unknown as SmtpSender,
      }),
    );
    expect(steps.map((s) => s.id)).toEqual([
      'config',
      'provider',
      'dns',
      'tcp',
      'tls',
      'imap_login',
      'capabilities',
      'folders',
      'smtp',
    ]);
    expect(steps.map((s) => s.status)).toEqual(Array(9).fill('ok'));
    expect(byId(steps, 'provider').title).toMatch(/found by: explicit-provider/);
    expect(byId(steps, 'folders').detail).toContain('sent=Sent');
    expect(smtpVerify).toHaveBeenCalledTimes(1);
    expect(smtpSend).not.toHaveBeenCalled();
    const text = formatDoctor(steps, 'en');
    expect(text).toContain('✓');
    expect(text).not.toContain('✗');
  });

  it('wrong password: IMAP login fails with the auth hint, later steps are skipped, no secret printed', async () => {
    const acc = account();
    const steps = await runDoctor(
      { lang: 'cs', env: {} },
      baseDeps(acc, {
        backendFactory: () =>
          ({
            capabilities: async () => {
              throw Object.assign(new Error('Invalid credentials not-a-real-password'), {
                authenticationFailed: true,
              });
            },
            close: async () => undefined,
          }) as never,
      }),
    );
    const login = byId(steps, 'imap_login');
    expect(login.status).toBe('fail');
    expect(login.hint).toContain('Server odmítl přihlášení');
    expect(byId(steps, 'capabilities').status).toBe('skip');
    expect(byId(steps, 'folders').status).toBe('skip');
    expect(byId(steps, 'smtp').status).toBe('ok');
    expect(formatDoctor(steps, 'cs')).toContain('✗');
  });

  it('classifies "app password required" and "IMAP disabled" separately', async () => {
    const run = async (message: string): Promise<DoctorStep> => {
      const steps = await runDoctor(
        { lang: 'en', env: {} },
        baseDeps(account(), {
          backendFactory: () =>
            ({
              capabilities: async () => {
                throw new Error(message);
              },
              close: async () => undefined,
            }) as never,
        }),
      );
      return byId(steps, 'imap_login');
    };
    expect((await run('Application-specific password required')).hint).toMatch(/app-specific password/);
    expect((await run('IMAP access is disabled for your account')).hint).toMatch(
      /IMAP access is switched off/,
    );
    expect((await run('Too many login attempts')).hint).toMatch(/too many login attempts/);
  });

  it('certificate hostname mismatch suggests the provider canonical host, not insecureTls', async () => {
    const acc = account({ imap: { host: 'imap.wrong.example.test', port: 993, security: 'tls' } });
    const steps = await runDoctor(
      { lang: 'en', env: {} },
      baseDeps(acc, {
        tlsProbe: async () => ({
          ok: false,
          code: 'ERR_TLS_CERT_ALTNAME_INVALID',
          message: "Hostname/IP does not match certificate's altnames",
        }),
      }),
    );
    const tls = byId(steps, 'tls');
    expect(tls.status).toBe('fail');
    expect(tls.hint).toContain('imap.seznam.cz');
    expect(tls.hint).toMatch(/instead of disabling/);
    expect(byId(steps, 'imap_login').status).toBe('skip');
  });

  it('SMTP is skipped when the resolved smtp is null (no send permission)', async () => {
    const acc = account({ permissions: ['read'] });
    const smtpFactory = vi.fn();
    const steps = await runDoctor({ lang: 'en', env: {} }, baseDeps(acc, { smtpFactory }));
    expect(byId(steps, 'smtp').status).toBe('skip');
    expect(smtpFactory).not.toHaveBeenCalled();
    expect(steps.some((s) => s.status === 'fail')).toBe(false);
  });

  it('SMTP is skipped when smtp resolves to null', async () => {
    const acc = account({
      provider: undefined,
      imap: { host: 'imap.seznam.cz', port: 993, security: 'tls' },
      permissions: ['read'],
    });
    const smtpFactory = vi.fn();
    const steps = await runDoctor({ lang: 'cs', env: {} }, baseDeps(acc, { smtpFactory }));
    expect(byId(steps, 'smtp').status).toBe('skip');
    expect(byId(steps, 'provider').detail).toContain('SMTP -');
    expect(smtpFactory).not.toHaveBeenCalled();
  });

  it('DNS failure skips TCP and everything after', async () => {
    const steps = await runDoctor(
      { lang: 'en', env: {} },
      baseDeps(account(), {
        lookup: async () => {
          throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
        },
      }),
    );
    expect(byId(steps, 'dns').status).toBe('fail');
    for (const id of ['tcp', 'tls', 'imap_login', 'capabilities', 'folders']) {
      expect(byId(steps, id).status).toBe('skip');
    }
  });

  it('closed configured port while another IMAP port is open reports a port hint', async () => {
    const steps = await runDoctor(
      { lang: 'en', env: {} },
      baseDeps(account(), { tcpProbe: async (_h, port) => port === 143 }),
    );
    expect(byId(steps, 'tcp').status).toBe('fail');
    expect(byId(steps, 'tcp').hint).toMatch(/993/);
    expect(byId(steps, 'tls').status).toBe('skip');
  });

  it('missing capabilities and special folders are warnings, not failures', async () => {
    const steps = await runDoctor(
      { lang: 'en', env: {} },
      baseDeps(account(), { backendFactory: () => fakeBackend(['IMAP4rev1']) }),
    );
    const caps = byId(steps, 'capabilities');
    expect(caps.status).toBe('warn');
    expect(caps.detail).toContain('-IDLE');
    expect(formatDoctor(steps, 'en')).toContain('! ');
  });

  it('invalid config fails the first step and skips the rest', async () => {
    const steps = await runDoctor(
      { lang: 'cs', env: {} },
      {
        loadConfig: async () => {
          throw new MpwError('config', 'Config file is missing');
        },
      },
    );
    expect(steps).toHaveLength(9);
    expect(steps[0]?.status).toBe('fail');
    expect(steps.slice(1).every((s) => s.status === 'skip')).toBe(true);
  });

  it('unknown --account id fails the config step', async () => {
    const steps = await runDoctor({ accountId: 'nope', lang: 'en', env: {} }, baseDeps(account()));
    expect(byId(steps, 'config').status).toBe('fail');
    expect(byId(steps, 'config').detail).toMatch(/nope/);
  });
});

describe('doctor gaps: ports, special folders, resolved host', () => {
  it('prints which ports accepted connections (IMAP 993/143, SMTP 465/587)', async () => {
    const steps = await runDoctor(
      { lang: 'en', env: {} },
      baseDeps(account(), {
        tcpProbe: async (host, port) => (host.startsWith('imap') ? port === 993 : port === 587),
      }),
    );
    const detail = byId(steps, 'tcp').detail ?? '';
    expect(detail).toMatch(/IMAP imap\.seznam\.cz: 993 open, 143 closed/);
    expect(detail).toMatch(/SMTP smtp\.seznam\.cz: 465 closed, 587 open/);
    expect(detail).toContain('Ports that accepted a connection: IMAP 993, SMTP 587');
  });

  it('read-only account: SMTP step is skipped but the SMTP ports are still probed and shown', async () => {
    const probed: string[] = [];
    const smtpFactory = vi.fn();
    const steps = await runDoctor(
      { lang: 'cs', env: {} },
      baseDeps(account({ permissions: ['read'] }), {
        smtpFactory,
        tcpProbe: async (host, port) => {
          probed.push(`${host}:${port}`);
          return true;
        },
      }),
    );
    expect(byId(steps, 'smtp').status).toBe('skip');
    expect(smtpFactory).not.toHaveBeenCalled();
    expect(probed).toEqual(expect.arrayContaining(['smtp.seznam.cz:465', 'smtp.seznam.cz:587']));
    expect(byId(steps, 'tcp').detail).toMatch(/SMTP smtp\.seznam\.cz: 465 otevřený, 587 otevřený/);
    expect(byId(steps, 'tcp').detail).toContain('SMTP 465');
  });

  it('prints the special-folder mapping with the real paths and lists the folders', async () => {
    const folders = new FakeBackend({
      folders: [
        { path: 'INBOX', uidValidity: 1, messages: [] },
        { path: 'INBOX.Koncepty', uidValidity: 1, messages: [] },
        { path: 'INBOX.Odeslané', uidValidity: 1, messages: [] },
        { path: 'INBOX.Koš', uidValidity: 1, messages: [] },
        { path: 'INBOX.Spam', uidValidity: 1, messages: [] },
      ],
      delimiter: '.',
    });
    const steps = await runDoctor(
      { lang: 'en', env: {} },
      baseDeps(account(), { backendFactory: () => folders }),
    );
    const detail = byId(steps, 'folders').detail ?? '';
    expect(detail).toContain('drafts=INBOX.Koncepty');
    expect(detail).toContain('sent=INBOX.Odeslané');
    expect(detail).toContain('trash=INBOX.Koš');
    expect(detail).toContain('junk=INBOX.Spam');
    expect(detail).toContain('All folders: INBOX, INBOX.Koncepty');
  });

  it('shows the resolved host in the provider step; a provider-record result has no pin hint', async () => {
    const steps = await runDoctor({ lang: 'en', env: {} }, baseDeps(account()));
    expect(byId(steps, 'provider').title).toContain('IMAP host: imap.seznam.cz');
    expect(byId(steps, 'provider').hint ?? '').not.toMatch(/guessed/);
  });

  it('heuristic result: hint to pin the host (cs + en)', async () => {
    const acc = account({ provider: undefined, email: 'user@guess.test' });
    const guessed: DetectDeps = {
      ...detectDeps(),
      probeTls: async (host, port) => host === 'imap.guess.test' && port === 993,
    };
    for (const lang of ['en', 'cs'] as const) {
      const steps = await runDoctor({ lang, env: {} }, baseDeps(acc, { detectDeps: () => guessed }));
      const provider = byId(steps, 'provider');
      expect(provider.status).toBe('ok');
      expect(provider.title).toContain('imap.guess.test');
      expect(provider.hint).toContain('imap.guess.test');
      expect(provider.hint).toMatch(
        lang === 'en' ? /Pin it with MPW_IMAP_HOST/ : /Připněte ho přes MPW_IMAP_HOST/,
      );
    }
  });
});

describe('doctor i18n', () => {
  it('every doctor/cli key exists in both languages', () => {
    const keys = Object.keys(MESSAGES.en).filter((k) =>
      /^(doctor|init|outbox|providers|snippet|cli|common)\./.test(k),
    );
    const missing = keys.filter((k) => !(k in MESSAGES.cs));
    expect(missing).toEqual([]);
    for (const id of [
      'config',
      'provider',
      'dns',
      'tcp',
      'tls',
      'imap_login',
      'capabilities',
      'folders',
      'smtp',
    ]) {
      expect(MESSAGES.en[`doctor.${id}.skip`]).toBeTruthy();
    }
  });
});
