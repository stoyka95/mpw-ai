import { Duplex } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountConfig, Endpoint } from '../../src/config/schema.js';
import { MpwError } from '../../src/errors.js';
import {
  checkGreeting,
  defaultDetectDeps,
  negotiateStartTls,
  resolveEndpoints,
  StreamReader,
  type DetectDeps,
} from '../../src/providers/detect.js';
import { loadRegistry, type ProviderRecord } from '../../src/providers/registry.js';

const realRegistry = loadRegistry();

/** Test-only provider recognised by MX host name (no shipped record has mxPatterns). */
const MX_PROVIDER: ProviderRecord = {
  id: 'testmx',
  name: 'Test MX Hosting',
  country: [],
  match: { domains: [], mxPatterns: ['\\.mx\\.hosting-example\\.test$'] },
  imap: { host: 'imap.hosting-example.test', port: 993, security: 'tls' },
  smtp: { host: 'smtp.hosting-example.test', port: 587, security: 'starttls' },
  requirements: { imapMustBeEnabled: false, appPassword: 'unknown' },
  supported: true,
  notes: { en: 'Test record.', cs: 'Testovací záznam.' },
  verified: 'no',
  source: [],
};

function account(overrides: Partial<AccountConfig> = {}): AccountConfig {
  return {
    email: 'user@example.test',
    auth: { passwordEnv: 'MPW_PASSWORD' },
    permissions: ['read'],
    folders: { allow: ['*'], deny: [] },
    insecureTls: false,
    ...overrides,
  };
}

interface Mocks {
  deps: DetectDeps;
  resolveMx: ReturnType<typeof vi.fn>;
  resolveSrv: ReturnType<typeof vi.fn>;
  fetchAutoconfig: ReturnType<typeof vi.fn>;
  probeTls: ReturnType<typeof vi.fn>;
  probeStartTls: ReturnType<typeof vi.fn>;
}

/** Everything fails by default; tests opt in to what works. `ok` lists "host:port" strings that probe true. */
function mocks(
  opts: {
    mx?: { exchange: string; priority: number }[];
    srv?: Record<string, { name: string; port: number; priority: number; weight: number }[]>;
    autoconfig?: { imap?: Endpoint; smtp?: Endpoint } | null;
    okTls?: string[];
    okStartTls?: string[];
    registry?: ProviderRecord[];
  } = {},
): Mocks {
  const resolveMx = vi.fn(async () => opts.mx ?? []);
  const resolveSrv = vi.fn(async (name: string) => opts.srv?.[name] ?? []);
  const fetchAutoconfig = vi.fn(async () => opts.autoconfig ?? null);
  const probeTls = vi.fn(async (host: string, port: number) =>
    (opts.okTls ?? []).includes(`${host}:${port}`),
  );
  const probeStartTls = vi.fn(async (host: string, port: number) =>
    (opts.okStartTls ?? []).includes(`${host}:${port}`),
  );
  return {
    deps: {
      resolveMx,
      resolveSrv,
      fetchAutoconfig,
      probeTls,
      probeStartTls,
      registry: opts.registry ?? realRegistry,
    },
    resolveMx,
    resolveSrv,
    fetchAutoconfig,
    probeTls,
    probeStartTls,
  };
}

function expectNoNetwork(m: Mocks): void {
  expect(m.resolveMx).not.toHaveBeenCalled();
  expect(m.resolveSrv).not.toHaveBeenCalled();
  expect(m.fetchAutoconfig).not.toHaveBeenCalled();
  expect(m.probeTls).not.toHaveBeenCalled();
  expect(m.probeStartTls).not.toHaveBeenCalled();
}

async function failure(p: Promise<unknown>): Promise<MpwError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(MpwError);
    return err as MpwError;
  }
  throw new Error('expected rejection');
}

beforeEach(() => {
  process.env['MPW_LOG_LEVEL'] = 'error'; // keep the test output quiet; the logging test raises it
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env['MPW_LOG_LEVEL'];
});

describe('resolveEndpoints: explicit settings', () => {
  it('explicit imap.host wins, defaults port/security, and does no detection', async () => {
    const m = mocks();
    const r = await resolveEndpoints(
      account({ imap: { host: 'imap.mine.test' }, smtp: { host: 'smtp.mine.test', port: 587 } }),
      m.deps,
    );
    expect(r).toEqual({
      imap: { host: 'imap.mine.test', port: 993, security: 'tls' },
      smtp: { host: 'smtp.mine.test', port: 587, security: 'starttls' },
      detectedBy: 'explicit-host',
    });
    expectNoNetwork(m);
  });

  it('infers STARTTLS from port 143 and honours an explicit security', async () => {
    const m = mocks();
    const a = await resolveEndpoints(account({ imap: { host: 'h.test', port: 143 } }), m.deps);
    expect(a.imap).toEqual({ host: 'h.test', port: 143, security: 'starttls' });
    const b = await resolveEndpoints(account({ imap: { host: 'h.test', security: 'starttls' } }), m.deps);
    expect(b.imap).toEqual({ host: 'h.test', port: 143, security: 'starttls' });
    const c = await resolveEndpoints(
      account({ imap: { host: 'h.test', port: 1993, security: 'tls' } }),
      m.deps,
    );
    expect(c.imap).toEqual({ host: 'h.test', port: 1993, security: 'tls' });
    expectNoNetwork(m);
  });

  it('explicit host with a known provider attaches it and borrows its SMTP', async () => {
    const m = mocks();
    const r = await resolveEndpoints(
      account({ provider: 'seznam', imap: { host: 'imap.mine.test' } }),
      m.deps,
    );
    expect(r.detectedBy).toBe('explicit-host');
    expect(r.provider?.id).toBe('seznam');
    expect(r.smtp).toEqual({ host: 'smtp.seznam.cz', port: 465, security: 'tls' });
  });

  it('explicit host without SMTP: null for read-only accounts, discovered by probing when send is allowed', async () => {
    const readOnly = mocks();
    expect(
      (await resolveEndpoints(account({ imap: { host: 'imap.mine.test' } }), readOnly.deps)).smtp,
    ).toBeNull();
    expectNoNetwork(readOnly);

    const sender = mocks({ okTls: ['smtp.mine.test:465'] });
    const r = await resolveEndpoints(
      account({ imap: { host: 'imap.mine.test' }, permissions: ['read', 'send'], email: 'u@mine.test' }),
      sender.deps,
    );
    expect(r.smtp).toEqual({ host: 'smtp.mine.test', port: 465, security: 'tls' });
    expect(r.detectedBy).toBe('explicit-host');
    expect(sender.probeTls).toHaveBeenCalledWith('smtp.mine.test', 465, false);
  });

  it('explicit provider: endpoints come from the record, nothing is probed', async () => {
    const m = mocks();
    const r = await resolveEndpoints(account({ provider: 'HUKOT' }), m.deps);
    expect(r.detectedBy).toBe('explicit-provider');
    expect(r.provider?.id).toBe('hukot');
    expect(r.imap).toEqual({ host: 'mail.hukot.net', port: 993, security: 'tls' });
    expect(r.smtp).toEqual({ host: 'mail.hukot.net', port: 465, security: 'tls' });
    expectNoNetwork(m);
  });

  it('explicit provider + partial smtp override changes port and derives security', async () => {
    const m = mocks();
    const r = await resolveEndpoints(account({ provider: 'hukot', smtp: { port: 587 } }), m.deps);
    expect(r.smtp).toEqual({ host: 'mail.hukot.net', port: 587, security: 'starttls' });
    expect(r.imap.host).toBe('mail.hukot.net');
  });

  it('explicit provider beats the e-mail domain', async () => {
    const m = mocks();
    const r = await resolveEndpoints(account({ email: 'me@seznam.cz', provider: 'forpsi' }), m.deps);
    expect(r.detectedBy).toBe('explicit-provider');
    expect(r.imap.host).toBe('imap.forpsi.com');
  });

  it('unknown explicit provider -> MpwError(config) listing known ids', async () => {
    const err = await failure(resolveEndpoints(account({ provider: 'nope' }), mocks().deps));
    expect(err.category).toBe('config');
    expect(err.hint).toContain('seznam');
  });

  it('rejects an e-mail without a usable domain', async () => {
    const err = await failure(resolveEndpoints(account({ email: 'user@localhost' }), mocks().deps));
    expect(err.category).toBe('config');
  });
});

describe('resolveEndpoints: registry matches', () => {
  it('matches the e-mail domain (seznam.cz) without any network', async () => {
    const m = mocks();
    const r = await resolveEndpoints(account({ email: 'Me@Seznam.CZ' }), m.deps);
    expect(r.detectedBy).toBe('domain');
    expect(r.provider?.id).toBe('seznam');
    expect(r.imap).toEqual({ host: 'imap.seznam.cz', port: 993, security: 'tls' });
    expect(r.smtp).toEqual({ host: 'smtp.seznam.cz', port: 465, security: 'tls' });
    expectNoNetwork(m);
  });

  it('matches an alias domain of a provider (email.cz -> seznam)', async () => {
    const r = await resolveEndpoints(account({ email: 'me@email.cz' }), mocks().deps);
    expect(r.provider?.id).toBe('seznam');
  });

  it('matches the MX host with a regex (case-insensitive, trailing dot, lowest priority first)', async () => {
    const m = mocks({
      mx: [
        { exchange: 'backup.other.test.', priority: 50 },
        { exchange: 'MX1.MX.Hosting-Example.test.', priority: 10 },
      ],
      registry: [...realRegistry, MX_PROVIDER],
    });
    const r = await resolveEndpoints(account({ email: 'me@customer.test' }), m.deps);
    expect(r.detectedBy).toBe('mx');
    expect(r.provider?.id).toBe('testmx');
    expect(r.imap.host).toBe('imap.hosting-example.test');
    expect(r.smtp).toEqual({ host: 'smtp.hosting-example.test', port: 587, security: 'starttls' });
    expect(m.resolveMx).toHaveBeenCalledWith('customer.test');
    expect(m.fetchAutoconfig).not.toHaveBeenCalled();
  });

  it('a failing MX lookup is not fatal', async () => {
    const m = mocks({ autoconfig: { imap: { host: 'imap.auto.test', port: 993, security: 'tls' } } });
    m.resolveMx.mockRejectedValue(Object.assign(new Error('queryMx ENODATA'), { code: 'ENODATA' }));
    const r = await resolveEndpoints(account(), m.deps);
    expect(r.detectedBy).toBe('autoconfig');
  });
});

describe('resolveEndpoints: unsupported providers', () => {
  it('outlook by domain -> oauth_required with the English note', async () => {
    const m = mocks();
    const err = await failure(resolveEndpoints(account({ email: 'me@outlook.com' }), m.deps));
    expect(err.category).toBe('oauth_required');
    expect(err.message).toContain('Outlook.com / Hotmail');
    expect(err.message).toContain('Not supported in the MVP');
    expect(err.hint).toBeTruthy();
    expectNoNetwork(m);
  });

  it('outlook by explicit provider -> oauth_required', async () => {
    const err = await failure(resolveEndpoints(account({ provider: 'outlook' }), mocks().deps));
    expect(err.category).toBe('oauth_required');
  });

  it('an unsupported record that is explicitly known not to need OAuth -> unsupported', async () => {
    const rec: ProviderRecord = {
      ...MX_PROVIDER,
      id: 'nope',
      supported: false,
      requirements: { ...MX_PROVIDER.requirements, oauth: false },
    };
    const err = await failure(
      resolveEndpoints(account({ provider: 'nope' }), mocks({ registry: [rec] }).deps),
    );
    expect(err.category).toBe('unsupported');
  });
});

describe('resolveEndpoints: autoconfig, SRV', () => {
  const imap: Endpoint = { host: 'imap.auto.test', port: 993, security: 'tls' };
  const smtp: Endpoint = { host: 'smtp.auto.test', port: 587, security: 'starttls' };

  it('uses autoconfig when the registry does not know the domain', async () => {
    const m = mocks({ autoconfig: { imap, smtp } });
    const r = await resolveEndpoints(account(), m.deps);
    expect(r).toEqual({ imap, smtp, detectedBy: 'autoconfig' });
    expect(m.fetchAutoconfig).toHaveBeenCalledWith('example.test', 'user@example.test');
    expect(m.resolveSrv).not.toHaveBeenCalled();
  });

  it('autoconfig without SMTP: null for read-only accounts', async () => {
    const r = await resolveEndpoints(account(), mocks({ autoconfig: { imap } }).deps);
    expect(r.smtp).toBeNull();
  });

  it('autoconfig that only has SMTP is ignored; a throwing autoconfig falls through', async () => {
    const m = mocks({ autoconfig: { smtp }, okTls: ['imap.example.test:993'] });
    expect((await resolveEndpoints(account(), m.deps)).detectedBy).toBe('probe');
    const t = mocks({ okTls: ['imap.example.test:993'] });
    t.fetchAutoconfig.mockRejectedValue(new Error('boom'));
    expect((await resolveEndpoints(account(), t.deps)).detectedBy).toBe('probe');
  });

  it('uses SRV records: lowest priority, highest weight, "." target skipped; SMTP from _submissions', async () => {
    const m = mocks({
      srv: {
        '_imaps._tcp.example.test': [
          { name: '.', port: 993, priority: 0, weight: 0 },
          { name: 'imap-b.srv.test.', port: 993, priority: 10, weight: 1 },
          { name: 'imap-a.srv.test.', port: 1993, priority: 10, weight: 50 },
          { name: 'imap-c.srv.test.', port: 993, priority: 20, weight: 100 },
        ],
        '_submissions._tcp.example.test': [{ name: 'smtp.srv.test', port: 465, priority: 0, weight: 0 }],
      },
    });
    const r = await resolveEndpoints(account(), m.deps);
    expect(r).toEqual({
      imap: { host: 'imap-a.srv.test', port: 1993, security: 'tls' },
      smtp: { host: 'smtp.srv.test', port: 465, security: 'tls' },
      detectedBy: 'srv',
    });
    expect(m.resolveSrv).toHaveBeenCalledWith('_imaps._tcp.example.test');
    expect(m.resolveSrv).toHaveBeenCalledWith('_submissions._tcp.example.test');
    expect(m.probeTls).not.toHaveBeenCalled();
  });

  it('ignores an SRV answer that only says "service not available"', async () => {
    const m = mocks({
      srv: { '_imaps._tcp.example.test': [{ name: '.', port: 0, priority: 0, weight: 0 }] },
      okTls: ['mail.example.test:993'],
    });
    const r = await resolveEndpoints(account(), m.deps);
    expect(r.detectedBy).toBe('probe');
    expect(r.imap.host).toBe('mail.example.test');
  });
});

describe('resolveEndpoints: probing', () => {
  it('probes imap.<domain> first: 993 TLS, with candidates reported', async () => {
    const m = mocks({
      okTls: ['imap.example.test:993', 'mail.example.test:993'],
      okStartTls: ['imap.example.test:143'],
    });
    const r = await resolveEndpoints(account(), m.deps);
    expect(r.detectedBy).toBe('probe');
    expect(r.imap).toEqual({ host: 'imap.example.test', port: 993, security: 'tls' });
    expect(r.smtp).toBeNull();
    expect(r.candidates).toEqual([
      { host: 'imap.example.test', port: 993, security: 'tls' },
      { host: 'mail.example.test', port: 993, security: 'tls' },
      { host: 'imap.example.test', port: 143, security: 'starttls' },
    ]);
  });

  it('falls back to STARTTLS on 143 when no TLS port validates', async () => {
    const r = await resolveEndpoints(account(), mocks({ okStartTls: ['mail.example.test:143'] }).deps);
    expect(r.imap).toEqual({ host: 'mail.example.test', port: 143, security: 'starttls' });
  });

  it('also probes MX hosts (priority order, trailing dot removed, capped at three)', async () => {
    const m = mocks({
      mx: [
        { exchange: 'mx4.host.test.', priority: 40 },
        { exchange: 'mx1.host.test.', priority: 10 },
        { exchange: 'mx2.host.test.', priority: 20 },
        { exchange: 'mx3.host.test.', priority: 30 },
      ],
      okTls: ['mx1.host.test:993'],
    });
    const r = await resolveEndpoints(account(), m.deps);
    expect(r.imap.host).toBe('mx1.host.test');
    const probed = m.probeTls.mock.calls.map((c) => c[0]);
    expect(probed).toEqual([
      'imap.example.test',
      'mail.example.test',
      'mx1.host.test',
      'mx2.host.test',
      'mx3.host.test',
    ]);
  });

  it('passes the insecure flag to the probes only when the account sets insecureTls', async () => {
    const strict = mocks({ okTls: ['imap.example.test:993'] });
    await resolveEndpoints(account(), strict.deps);
    expect(strict.probeTls.mock.calls.every((c) => c[2] === false)).toBe(true);
    expect(strict.probeStartTls.mock.calls.every((c) => c[2] === false)).toBe(true);
    const loose = mocks({ okTls: ['imap.example.test:993'] });
    await resolveEndpoints(account({ insecureTls: true }), loose.deps);
    expect(loose.probeTls.mock.calls.every((c) => c[2] === true)).toBe(true);
  });

  it('a throwing probe counts as "not validated"', async () => {
    const m = mocks({ okTls: ['mail.example.test:993'] });
    m.probeTls.mockImplementation(async (host: string, port: number) => {
      if (host === 'imap.example.test') throw new Error('ECONNRESET');
      return `${host}:${port}` === 'mail.example.test:993';
    });
    const r = await resolveEndpoints(account(), m.deps);
    expect(r.imap.host).toBe('mail.example.test');
  });

  it('with send permission it also finds SMTP: smtp.<domain> 465, then 587 STARTTLS', async () => {
    const tlsFirst = mocks({
      okTls: ['imap.example.test:993', 'smtp.example.test:465'],
      okStartTls: ['smtp.example.test:587'],
    });
    const a = await resolveEndpoints(account({ permissions: ['read', 'send'] }), tlsFirst.deps);
    expect(a.smtp).toEqual({ host: 'smtp.example.test', port: 465, security: 'tls' });
    const starttls = mocks({ okTls: ['imap.example.test:993'], okStartTls: ['smtp.example.test:587'] });
    const b = await resolveEndpoints(account({ permissions: ['read', 'send'] }), starttls.deps);
    expect(b.smtp).toEqual({ host: 'smtp.example.test', port: 587, security: 'starttls' });
  });

  it('SMTP discovery derives smtp.<x> from an imap.<x> host that is not on the mail domain', async () => {
    const m = mocks({
      mx: [{ exchange: 'imap.host.test', priority: 1 }],
      okTls: ['imap.host.test:993', 'smtp.host.test:465'],
    });
    // imap.example.test / mail.example.test do not validate; the MX host does.
    const r = await resolveEndpoints(account({ permissions: ['read', 'send'] }), m.deps);
    expect(r.imap.host).toBe('imap.host.test');
    expect(r.smtp).toEqual({ host: 'smtp.host.test', port: 465, security: 'tls' });
  });

  it('wedos (imap null): probes imap.<domain> and keeps the provider attached', async () => {
    const m = mocks({ okTls: ['imap.example.test:993'] });
    const r = await resolveEndpoints(account({ provider: 'wedos' }), m.deps);
    expect(r.detectedBy).toBe('probe');
    expect(r.provider?.id).toBe('wedos');
    expect(r.imap).toEqual({ host: 'imap.example.test', port: 993, security: 'tls' });
    expect(r.smtp).toBeNull();
    expect(m.probeTls).toHaveBeenCalledWith('imap.example.test', 993, false);
    expect(m.fetchAutoconfig).not.toHaveBeenCalled();
  });

  it('wedos with nothing reachable -> MpwError(config) that mentions the provider note', async () => {
    const err = await failure(resolveEndpoints(account({ provider: 'wedos' }), mocks().deps));
    expect(err.category).toBe('config');
    expect(err.message).toContain('Wedos');
    expect(err.message).toContain('imap.example.test');
    expect(err.hint).toContain('MPW_IMAP_HOST');
  });

  it('wedos with an explicit host never probes', async () => {
    const m = mocks();
    const r = await resolveEndpoints(
      account({ provider: 'wedos', imap: { host: 'wes1.imap.wedos.net' } }),
      m.deps,
    );
    expect(r.detectedBy).toBe('explicit-host');
    expect(r.provider?.id).toBe('wedos');
    expect(r.smtp).toBeNull();
    expectNoNetwork(m);
  });
});

describe('resolveEndpoints: everything fails', () => {
  it('throws a helpful MpwError(config)', async () => {
    const m = mocks({ mx: [{ exchange: 'mx.host.test.', priority: 1 }] });
    const err = await failure(resolveEndpoints(account(), m.deps));
    expect(err.category).toBe('config');
    expect(err.message).toContain('example.test');
    expect(err.message).toContain('imap.example.test');
    expect(err.message).toContain('mx.host.test');
    expect(err.hint).toContain('MPW_IMAP_HOST');
    expect(err.hint).toContain('insecureTls');
    expect(err.hint).toContain('MPW_PROVIDER');
  });
});

describe('resolveEndpoints: logging', () => {
  it('logs the result to stderr via log.info, without credentials', async () => {
    process.env['MPW_LOG_LEVEL'] = 'info';
    const writes: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    await resolveEndpoints(
      account({ email: 'user@seznam.cz', auth: { passwordEnv: 'MPW_PASSWORD' } }),
      mocks().deps,
    );
    const line = writes.find((w) => w.includes('endpoints resolved'));
    expect(line).toContain('INFO');
    expect(line).toContain('"detectedBy":"domain"');
    expect(line).toContain('imap.seznam.cz:993/tls');
    expect(line).not.toContain('user@');
    expect(line).not.toContain('MPW_PASSWORD');
  });
});

describe('defaultDetectDeps', () => {
  it('wires real implementations and the shipped registry without touching the network', () => {
    const d = defaultDetectDeps();
    for (const fn of [d.resolveMx, d.resolveSrv, d.fetchAutoconfig, d.probeTls, d.probeStartTls]) {
      expect(typeof fn).toBe('function');
    }
    expect(d.registry.map((p) => p.id)).toContain('seznam');
  });
});

// ------------------------------------------------------------------------------------------------
// Protocol exchange of the real probes, against scripted in-memory "servers".
// ------------------------------------------------------------------------------------------------

/** A Duplex whose far end is a function: it sees everything written and replies with `push`. */
function fakeServer(
  greeting: string | null,
  respond: (written: string, reply: (s: string) => void) => void,
): Duplex & { written: string[] } {
  const written: string[] = [];
  const sock = new Duplex({
    read() {},
    write(chunk: Buffer, _enc, cb) {
      const text = chunk.toString();
      written.push(text);
      respond(text, (s) => sock.push(s));
      cb();
    },
  }) as Duplex & { written: string[] };
  sock.written = written;
  if (greeting !== null) queueMicrotask(() => sock.push(greeting));
  return sock;
}

const imapServer = (
  caps: string,
  starttlsReply = 'a2 OK Begin TLS negotiation now\r\n',
): Duplex & { written: string[] } =>
  fakeServer('* OK IMAP ready\r\n', (line, reply) => {
    if (line.startsWith('a1 CAPABILITY')) reply(`* CAPABILITY IMAP4rev1 ${caps}\r\na1 OK done\r\n`);
    else if (line.startsWith('a2 STARTTLS')) reply(starttlsReply);
  });

const smtpServer = (
  ehloLines: string[],
  starttlsReply = '220 2.0.0 Ready to start TLS\r\n',
): Duplex & { written: string[] } =>
  fakeServer('220-mx.example.test ESMTP\r\n220 welcome\r\n', (line, reply) => {
    if (line.startsWith('EHLO'))
      reply(ehloLines.map((l, i) => `250${i === ehloLines.length - 1 ? ' ' : '-'}${l}\r\n`).join(''));
    else if (line.startsWith('STARTTLS')) reply(starttlsReply);
  });

describe('negotiateStartTls (IMAP, port 143)', () => {
  it('requires the STARTTLS capability, then issues STARTTLS', async () => {
    const s = imapServer('STARTTLS LOGINDISABLED');
    expect(await negotiateStartTls(s, 143)).toBe(true);
    expect(s.written).toEqual(['a1 CAPABILITY\r\n', 'a2 STARTTLS\r\n']);
  });
  it('stops when STARTTLS is not advertised (never sends STARTTLS)', async () => {
    const s = imapServer('AUTH=PLAIN');
    expect(await negotiateStartTls(s, 143)).toBe(false);
    expect(s.written).toEqual(['a1 CAPABILITY\r\n']);
  });
  it('fails when the server refuses STARTTLS or the greeting is not an IMAP OK', async () => {
    expect(await negotiateStartTls(imapServer('STARTTLS', 'a2 NO not now\r\n'), 143)).toBe(false);
    const bye = fakeServer('* BYE go away\r\n', () => undefined);
    expect(await negotiateStartTls(bye, 143)).toBe(false);
    expect(bye.written).toEqual([]);
  });
  it('does not mistake the word STARTTLS inside another token for the capability', async () => {
    expect(await negotiateStartTls(imapServer('XSTARTTLSX'), 143)).toBe(false);
  });
});

describe('negotiateStartTls (SMTP, ports 587/25)', () => {
  it('reads multi-line replies, requires STARTTLS in EHLO, then upgrades', async () => {
    const s = smtpServer(['mx.example.test', 'PIPELINING', 'STARTTLS', '8BITMIME']);
    expect(await negotiateStartTls(s, 587)).toBe(true);
    expect(s.written).toEqual(['EHLO localhost\r\n', 'STARTTLS\r\n']);
  });
  it('stops when EHLO does not list STARTTLS', async () => {
    const s = smtpServer(['mx.example.test', 'PIPELINING', 'AUTH PLAIN']);
    expect(await negotiateStartTls(s, 25)).toBe(false);
    expect(s.written).toEqual(['EHLO localhost\r\n']);
  });
  it('fails on a refusal, on a non-220 greeting', async () => {
    expect(await negotiateStartTls(smtpServer(['x', 'STARTTLS'], '454 TLS not available\r\n'), 587)).toBe(
      false,
    );
    const busy = fakeServer('554 no service\r\n', () => undefined);
    expect(await negotiateStartTls(busy, 587)).toBe(false);
  });
  it('rejects when the connection closes mid-negotiation', async () => {
    const s = fakeServer('220 hello\r\n', (line) => {
      if (line.startsWith('EHLO')) s.destroy();
    });
    await expect(negotiateStartTls(s, 587)).rejects.toThrow();
  });
});

describe('checkGreeting (implicit TLS ports)', () => {
  it('993 needs an IMAP OK/PREAUTH, 465 a 220, other ports pass', async () => {
    const ok993 = new StreamReader(fakeServer('* OK Dovecot ready.\r\n', () => undefined));
    expect(await checkGreeting(ok993, 993)).toBe(true);
    const web = new StreamReader(fakeServer('* NO nope\r\n', () => undefined));
    expect(await checkGreeting(web, 993)).toBe(false);
    const ok465 = new StreamReader(fakeServer('220 smtp.example.test ESMTP\r\n', () => undefined));
    expect(await checkGreeting(ok465, 465)).toBe(true);
    const bad465 = new StreamReader(fakeServer('421 busy\r\n', () => undefined));
    expect(await checkGreeting(bad465, 465)).toBe(false);
    expect(await checkGreeting(new StreamReader(fakeServer(null, () => undefined)), 2993)).toBe(true);
  });
});
