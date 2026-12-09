import { describe, expect, it, vi } from 'vitest';
import { FakeBackend, type FakeFolder } from '../src/backend/fake.js';
import type { SmtpSender } from '../src/backend/smtp.js';
import { DEFAULT_LIMITS, type AccountConfig, type AppConfig } from '../src/config/schema.js';
import { formatDoctor, runDoctor, type DoctorDeps, type DoctorStep } from '../src/doctor.js';
import { PasswordError } from '../src/config/secrets.js';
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

function msg(date: string): string {
  return `Date: ${date}\r\nFrom: a@example.test\r\nTo: b@example.test\r\nSubject: x\r\n\r\nbody\r\n`;
}
function hukotFolder(path: string, dates: string[] = []): FakeFolder {
  return {
    path,
    uidValidity: 1,
    messages: dates.map((d, i) => ({ uid: i + 1, raw: msg(d), flags: ['\\Seen'] })),
  };
}
function hukotBackend(): FakeBackend {
  return new FakeBackend({
    capabilities: ['IMAP4rev1', 'IDLE', 'MOVE', 'UIDPLUS'],
    delimiter: '.',
    folders: [
      hukotFolder('INBOX'),
      hukotFolder('Sent', ['Mon, 01 Jun 2026 10:00:00 +0000']),
      hukotFolder('Drafts'),
      hukotFolder('Archive'),
      hukotFolder('Spam'),
      hukotFolder('Trash'),
      hukotFolder('Koncepty', ['Tue, 01 Sep 2026 10:00:00 +0000']),
      hukotFolder('Kos', ['Mon, 01 Jun 2026 10:00:00 +0000']),
      hukotFolder('Odeslane', ['Tue, 01 Dec 2026 10:00:00 +0000', 'Wed, 02 Dec 2026 10:00:00 +0000']),
      hukotFolder('Odeslane.Sent', ['Tue, 01 Dec 2026 10:00:00 +0000']),
    ],
  });
}

describe('doctor: duplicate special folders', () => {
  it('prints chosen folder, reason, candidates with count and newest date, and the override hint (status ok)', async () => {
    const steps = await runDoctor(
      { lang: 'en', env: {} },
      baseDeps(account(), { backendFactory: () => hukotBackend() }),
    );
    const f = byId(steps, 'folders');
    expect(f.status).toBe('ok');
    const detail = f.detail ?? '';
    expect(detail).toContain('sent=Odeslane (newest message)');
    expect(detail).toContain('trash=Kos (most messages)');
    expect(detail).toContain('drafts=Koncepty');
    expect(detail).toContain('archive=Archive (only candidate)');
    expect(detail).toContain(
      'sent: using "Odeslane", candidates: Sent (1 messages, newest 2026-06-01 10:00); Odeslane (2 messages, newest 2026-12-02 10:00)',
    );
    expect(f.hint).toContain('MPW_FOLDER_');
    expect(f.hint).toContain('folders.special.');
    const text = formatDoctor(steps, 'en');
    expect(text).toContain('\n    sent: using');
  });

  it('Czech output and a configured override (no hint for a pinned role)', async () => {
    const steps = await runDoctor(
      { lang: 'cs', env: {} },
      baseDeps(
        account({
          folders: { allow: ['*'], deny: [], special: { sent: 'Sent', trash: 'Trash', drafts: 'Drafts' } },
        }),
        {
          backendFactory: () => hukotBackend(),
        },
      ),
    );
    const f = byId(steps, 'folders');
    expect(f.detail).toContain('sent=Sent (nastaveno ručně)');
    expect(f.detail).toContain('nejnovější');
    expect(f.hint ?? '').not.toContain('sent');
  });

  it('a configured folder that does not exist fails the folders step with the config hint', async () => {
    const steps = await runDoctor(
      { lang: 'en', env: {} },
      baseDeps(account({ folders: { allow: ['*'], deny: [], special: { sent: 'Nope' } } }), {
        backendFactory: () => hukotBackend(),
      }),
    );
    const f = byId(steps, 'folders');
    expect(f.status).toBe('fail');
    expect(f.detail).toContain('"Nope"');
    expect(f.hint).toContain('MPW_FOLDER_SENT');
  });
});

describe('doctor: password failure', () => {
  const failing = (): FakeBackend => {
    const b = fakeBackend();
    b.capabilities = async () => {
      throw new PasswordError('config', 'auth.passwordCommand "pass" failed with exit code 1.', {
        hint: 'Run the command manually in a terminal to see its error output.',
      });
    };
    return b;
  };

  it('shows a dedicated hint (cs + en), not the generic "run mpw-ai init" config hint', async () => {
    for (const lang of ['en', 'cs'] as const) {
      const steps = await runDoctor({ lang, env: {} }, baseDeps(account(), { backendFactory: failing }));
      const login = byId(steps, 'imap_login');
      expect(login.status).toBe('fail');
      expect(login.hint).toContain('MPW_PASSWORD_COMMAND');
      expect(login.hint).not.toMatch(/mpw-ai init/);
      expect(login.hint).toMatch(lang === 'en' ? /manually in a terminal/ : /ručně v terminálu/);
      expect(login.detail).not.toContain('not-a-real-password');
    }
  });

  it('a plain config error elsewhere keeps the generic hint', async () => {
    const b = fakeBackend();
    b.capabilities = async () => {
      throw new MpwError('config', 'bad');
    };
    const steps = await runDoctor({ lang: 'en', env: {} }, baseDeps(account(), { backendFactory: () => b }));
    expect(byId(steps, 'imap_login').hint).toMatch(/mpw-ai init/);
  });
});
