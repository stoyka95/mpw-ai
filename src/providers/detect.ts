import dns from 'node:dns';
import net from 'node:net';
import tls from 'node:tls';
import type { Duplex } from 'node:stream';
import type { AccountConfig, Endpoint, Security } from '../config/schema.js';
import { MpwError } from '../errors.js';
import { log } from '../log.js';
import { fetchAutoconfig as fetchAutoconfigXml } from './autoconfig.js';
import { isPublicAddress, looksLikeIpLiteral } from './netguard.js';
import { loadRegistry, type ProviderRecord } from './registry.js';

export type DetectedBy =
  'explicit-host' | 'explicit-provider' | 'domain' | 'mx' | 'autoconfig' | 'srv' | 'probe';

export interface ResolvedEndpoints {
  imap: Endpoint;
  smtp: Endpoint | null;
  detectedBy: DetectedBy;
  provider?: ProviderRecord;
  candidates?: Endpoint[]; // probe alternatives (validated), best first
  /**
   * True when the endpoints were derived from DNS/published data or probing (`mx`, `autoconfig`, `srv`,
   * `probe`) instead of an explicit setting or a registry record: the user should pin them (imap.host).
   */
  heuristic: boolean;
}

export interface DetectDeps {
  resolveMx(domain: string): Promise<{ exchange: string; priority: number }[]>;
  resolveSrv(name: string): Promise<{ name: string; port: number; priority: number; weight: number }[]>;
  fetchAutoconfig(domain: string, email: string): Promise<{ imap?: Endpoint; smtp?: Endpoint } | null>;
  probeTls(host: string, port: number, insecure: boolean): Promise<boolean>; // full cert validation unless insecure
  probeStartTls(host: string, port: number, insecure: boolean): Promise<boolean>; // must see STARTTLS capability, then upgrade+validate
  registry: ProviderRecord[];
  /**
   * All addresses `host` resolves to. Used to refuse DNS-derived hosts that point into private/loopback/
   * link-local/CGNAT/unique-local space (they would receive the mailbox password). `defaultDetectDeps()` always
   * provides it; when a test double omits it, the resolution check is skipped (literal IPs are still refused).
   */
  lookupHost?(host: string): Promise<string[]>;
}

const PROBE_TIMEOUT_MS = 5000;
const MAX_MX_CANDIDATES = 3;
const DOMAIN_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const HOST_RE = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;

type Kind = 'imap' | 'smtp';

// ---------------------------------------------------------------------------------------------
// Real probes (network). The protocol exchange is separated from the sockets so it can be unit
// tested with in-memory streams.
// ---------------------------------------------------------------------------------------------

/** Result of `StreamReader.read`: everything consumed so far (`text`) and the regexp match inside it. */
export interface ReadResult {
  text: string;
  match: RegExpExecArray;
}

const MAX_STREAM_BYTES = 64 * 1024;

/** Accumulates socket text; `read(re)` resolves once the buffer matches and consumes up to the match end. */
export class StreamReader {
  private buf = '';
  private waiter: { re: RegExp; resolve: (r: ReadResult) => void; reject: (e: Error) => void } | null = null;
  private failure: Error | null = null;

  constructor(socket: Duplex) {
    const fail = (err?: Error): void => {
      this.failure ??= err ?? new Error('connection closed');
      this.waiter?.reject(this.failure);
      this.waiter = null;
    };
    socket.on('data', (chunk: Buffer | string) => {
      this.buf += chunk.toString('latin1');
      if (this.buf.length > MAX_STREAM_BYTES) {
        this.buf = '';
        const err = new Error('probe response too large');
        fail(err);
        socket.destroy(err);
        return;
      }
      this.check();
    });
    socket.on('error', fail);
    socket.on('close', () => fail());
    socket.on('end', () => fail());
  }

  private take(re: RegExp): ReadResult | null {
    const match = re.exec(this.buf);
    if (!match) return null;
    const end = match.index + match[0].length;
    const text = this.buf.slice(0, end);
    this.buf = this.buf.slice(end);
    return { text, match };
  }

  private check(): void {
    if (!this.waiter) return;
    const r = this.take(this.waiter.re);
    if (r) {
      const { resolve } = this.waiter;
      this.waiter = null;
      resolve(r);
    }
  }

  read(re: RegExp): Promise<ReadResult> {
    return new Promise((resolve, reject) => {
      // Data that arrived before a close may still satisfy the pattern.
      const r = this.take(re);
      if (r) resolve(r);
      else if (this.failure) reject(this.failure);
      else this.waiter = { re, resolve, reject };
    });
  }
}

const IMAP_LINE = /^\* [^\n]*\n/m;
const SMTP_FINAL_LINE = /^(\d{3}) [^\n]*\n/m;

/** IMAP/SMTP greeting sanity check for implicit-TLS ports. Other ports are accepted as is. */
export async function checkGreeting(reader: StreamReader, port: number): Promise<boolean> {
  if (port === 993) return /^\* (OK|PREAUTH)/i.test((await reader.read(IMAP_LINE)).text);
  if (port === 465) return (await reader.read(SMTP_FINAL_LINE)).match[1] === '220';
  return true;
}

/**
 * Runs the plaintext part of a STARTTLS negotiation on `socket` (already connected, nothing read yet).
 * Resolves true only when the server advertised STARTTLS and accepted the command; the caller must then
 * upgrade the socket to TLS. Port 143 speaks IMAP; 587/25 (and anything else) speak SMTP.
 */
export async function negotiateStartTls(
  socket: Duplex,
  port: number,
  reader: StreamReader = new StreamReader(socket),
): Promise<boolean> {
  if (port === 143) {
    if (!/^\* (OK|PREAUTH)/i.test((await reader.read(IMAP_LINE)).text)) return false;
    socket.write('a1 CAPABILITY\r\n');
    const caps = (await reader.read(/^a1 (OK|NO|BAD)[^\n]*\n/im)).text;
    if (!/^a1 OK/im.test(caps) || !/^\* CAPABILITY\b[^\n]*\bSTARTTLS\b/im.test(caps)) return false;
    socket.write('a2 STARTTLS\r\n');
    return /^a2 OK/im.test((await reader.read(/^a2 (OK|NO|BAD)[^\n]*\n/im)).text);
  }
  // SMTP: a multi-line reply ends with "NNN <text>" (a space instead of a dash after the code).
  if ((await reader.read(SMTP_FINAL_LINE)).match[1] !== '220') return false;
  socket.write('EHLO localhost\r\n');
  const ehlo = await reader.read(SMTP_FINAL_LINE);
  if (ehlo.match[1] !== '250' || !/^250[- ]STARTTLS\s*$/im.test(ehlo.text)) return false;
  socket.write('STARTTLS\r\n');
  return (await reader.read(SMTP_FINAL_LINE)).match[1] === '220';
}

function serverName(host: string): { servername?: string } {
  return net.isIP(host) ? {} : { servername: host };
}

/** Real TLS probe: handshake with full certificate validation (unless insecure) plus a greeting check. */
function realProbeTls(host: string, port: number, insecure: boolean): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const socket = tls.connect({ host, port, rejectUnauthorized: !insecure, ...serverName(host) });
    const finish = (ok: boolean): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), PROBE_TIMEOUT_MS);
    socket.once('error', () => finish(false));
    socket.once('secureConnect', () => {
      if (!insecure && !socket.authorized) return finish(false);
      checkGreeting(new StreamReader(socket), port).then(finish, () => finish(false));
    });
  });
}

/** Real STARTTLS probe: TCP, plaintext negotiation, upgrade, validate the certificate. */
function realProbeStartTls(host: string, port: number, insecure: boolean): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const raw = net.connect({ host, port });
    let upgraded: tls.TLSSocket | undefined;
    const finish = (ok: boolean): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      upgraded?.destroy();
      raw.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), PROBE_TIMEOUT_MS);
    raw.once('error', () => finish(false));
    raw.once('connect', () => {
      negotiateStartTls(raw, port).then(
        (ready) => {
          if (!ready) return finish(false);
          raw.removeAllListeners('data'); // hand the byte stream over to TLS
          const secure = tls.connect({ socket: raw, rejectUnauthorized: !insecure, ...serverName(host) });
          upgraded = secure;
          secure.once('error', () => finish(false));
          secure.once('secureConnect', () => finish(insecure || secure.authorized));
        },
        () => finish(false),
      );
    });
  });
}

export function defaultDetectDeps(): DetectDeps {
  return {
    resolveMx: (domain) => dns.promises.resolveMx(domain),
    resolveSrv: (name) => dns.promises.resolveSrv(name),
    fetchAutoconfig: async (domain, email) => {
      const found = await fetchAutoconfigXml(domain, email);
      if (!found) return null;
      log.debug('autoconfig found', { url: found.url });
      return {
        ...(found.result.imap ? { imap: found.result.imap } : {}),
        ...(found.result.smtp ? { smtp: found.result.smtp } : {}),
      };
    },
    probeTls: realProbeTls,
    probeStartTls: realProbeStartTls,
    registry: loadRegistry(),
    lookupHost: async (host) => {
      const lookup = dns.promises.lookup(host, { all: true, verbatim: true });
      const timeout = new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('lookup timeout')), PROBE_TIMEOUT_MS).unref();
      });
      return (await Promise.race([lookup, timeout])).map((a) => a.address);
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------------------------

const DEFAULT_PORT: Record<Kind, Record<Security, number>> = {
  imap: { tls: 993, starttls: 143 },
  smtp: { tls: 465, starttls: 587 },
};

function securityFromPort(kind: Kind, port: number): Security | undefined {
  if (port === DEFAULT_PORT[kind].tls) return 'tls';
  if (port === DEFAULT_PORT[kind].starttls || (kind === 'smtp' && port === 25)) return 'starttls';
  return undefined;
}

/** Applies a user override (`imap` / `smtp` in the account config) on top of a detected endpoint. */
function applyOverride(
  kind: Kind,
  base: Endpoint | null,
  ov: Partial<Endpoint> | undefined,
): Endpoint | null {
  if (!ov || (ov.host === undefined && ov.port === undefined && ov.security === undefined)) return base;
  const host = ov.host ?? base?.host;
  if (host === undefined) return base;
  const security: Security =
    ov.security ??
    (ov.port !== undefined ? securityFromPort(kind, ov.port) : undefined) ??
    base?.security ??
    'tls';
  const port = ov.port ?? (base && security === base.security ? base.port : DEFAULT_PORT[kind][security]);
  return { host, port, security };
}

function wantsSmtp(account: AccountConfig): boolean {
  return account.permissions.includes('send');
}

function stripDot(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, '');
}

function unsupportedError(p: ProviderRecord): MpwError {
  const category = p.requirements.oauth === false ? 'unsupported' : 'oauth_required';
  return new MpwError(category, `${p.name} is not supported yet. ${p.notes.en}`, {
    hint: 'Use a mailbox that accepts a password or app password over IMAP, or set imap.host/smtp.host manually if your server does.',
  });
}

function matchesMx(p: ProviderRecord, host: string): boolean {
  return p.match.mxPatterns.some((pattern) => {
    try {
      return new RegExp(pattern, 'i').test(host);
    } catch {
      return false; // registry validation rejects bad regexes; stay defensive
    }
  });
}

async function safe<T>(op: () => Promise<T>, fallback: T, what: string): Promise<T> {
  try {
    return await op();
  } catch (err) {
    log.debug(`${what} failed`, { error: err instanceof Error ? err.message : String(err) });
    return fallback;
  }
}

interface Ctx {
  account: AccountConfig;
  deps: DetectDeps;
  domain: string;
  /** Host -> verdict cache for the public-address check. */
  publicHosts: Map<string, boolean>;
  /** DNS-derived hosts that were refused because they resolve to non-public addresses (for the error text). */
  rejected: string[];
  mx?: { exchange: string; priority: number }[];
}

async function getMx(ctx: Ctx): Promise<{ exchange: string; priority: number }[]> {
  if (!ctx.mx) {
    const records = await safe(() => ctx.deps.resolveMx(ctx.domain), [], 'MX lookup');
    ctx.mx = records
      .map((r) => ({ exchange: stripDot(r.exchange), priority: r.priority }))
      .filter((r) => r.exchange !== '' && HOST_RE.test(r.exchange))
      .sort((a, b) => a.priority - b.priority);
  }
  return ctx.mx;
}

/**
 * Is a DNS-derived `host` safe to talk to (and to send credentials to)? Literal/numeric IP hosts and hosts
 * that resolve to any private, loopback, link-local, CGNAT, unique-local or other non-global address are
 * refused (a forged MX/SRV/autoconfig answer could otherwise aim the client at the user's own network).
 * Not used for hosts the user configured explicitly. Resolution happens again at connect time, so a DNS
 * rebinding race remains possible; pinning imap.host is the real fix (see the heuristic warning).
 */
async function isPublicHost(ctx: Ctx, host: string): Promise<boolean> {
  const cached = ctx.publicHosts.get(host);
  if (cached !== undefined) return cached;
  let ok: boolean;
  if (looksLikeIpLiteral(host)) {
    ok = false;
  } else if (ctx.deps.lookupHost) {
    const lookup = ctx.deps.lookupHost;
    const addresses = await safe(() => lookup(host), [] as string[], `address lookup ${host}`);
    ok = addresses.length > 0 && addresses.every(isPublicAddress);
  } else {
    ok = true;
  }
  if (!ok) {
    ctx.rejected.push(host);
    log.warn('auto-detection ignored a host that does not resolve to a public address', { host });
  }
  ctx.publicHosts.set(host, ok);
  return ok;
}

/** Ports DNS-published SRV targets may use (_imaps = implicit TLS 993, _submissions = implicit TLS 465). */
const SRV_PORTS: Record<Kind, ReadonlySet<number>> = {
  imap: new Set([993]),
  smtp: new Set([465]),
};

/** Probes `host:port` for one security mode. Never throws. Never with certificate validation off. */
async function probeOne(ctx: Ctx, host: string, port: number, security: Security): Promise<boolean> {
  const probe = security === 'tls' ? ctx.deps.probeTls : ctx.deps.probeStartTls;
  return safe(() => probe(host, port, false), false, `probe ${host}:${port}`);
}

/** Validated endpoints for `hosts`: all implicit-TLS candidates first, then STARTTLS ones. */
async function probeHosts(ctx: Ctx, kind: Kind, allHosts: string[]): Promise<Endpoint[]> {
  const checked = await Promise.all(allHosts.map((h) => isPublicHost(ctx, h)));
  const hosts = allHosts.filter((_, i) => checked[i]);
  const tiers: Endpoint[] = [
    ...hosts.map((host) => ({ host, port: DEFAULT_PORT[kind].tls, security: 'tls' as const })),
    ...hosts.map((host) => ({ host, port: DEFAULT_PORT[kind].starttls, security: 'starttls' as const })),
  ];
  const results = await Promise.all(tiers.map((e) => probeOne(ctx, e.host, e.port, e.security)));
  return tiers.filter((_, i) => results[i]);
}

function unique(list: string[]): string[] {
  return [...new Set(list)];
}

async function probeImap(
  ctx: Ctx,
): Promise<{ imap: Endpoint; candidates: Endpoint[]; tried: string[] } | null> {
  const mxHosts = (await getMx(ctx)).map((r) => r.exchange).slice(0, MAX_MX_CANDIDATES);
  const hosts = unique([`imap.${ctx.domain}`, `mail.${ctx.domain}`, ...mxHosts]);
  const found = await probeHosts(ctx, 'imap', hosts);
  const [imap] = found;
  return imap ? { imap, candidates: found, tried: hosts } : null;
}

async function probeSmtp(ctx: Ctx, imapHost: string): Promise<Endpoint | null> {
  const mxHosts = (await getMx(ctx)).map((r) => r.exchange).slice(0, MAX_MX_CANDIDATES);
  const swapped = imapHost.startsWith('imap.') ? `smtp.${imapHost.slice(5)}` : undefined;
  const hosts = unique([
    ...(swapped ? [swapped] : []),
    `smtp.${ctx.domain}`,
    imapHost,
    `mail.${ctx.domain}`,
    ...mxHosts,
  ]);
  return (await probeHosts(ctx, 'smtp', hosts))[0] ?? null;
}

interface Found {
  imap: Endpoint;
  smtp: Endpoint | null;
  provider?: ProviderRecord;
  candidates?: Endpoint[];
}

/** Completes a result: user overrides, then SMTP discovery when the account may send. */
async function finish(ctx: Ctx, detectedBy: DetectedBy, found: Found): Promise<ResolvedEndpoints> {
  const { account } = ctx;
  const imap = applyOverride('imap', found.imap, account.imap) ?? found.imap;
  let smtp = applyOverride('smtp', found.smtp, account.smtp);
  let smtpProbed = false;
  if (smtp === null && wantsSmtp(account)) {
    smtp = await probeSmtp(ctx, imap.host);
    smtpProbed = smtp !== null;
  }
  const heuristic =
    detectedBy === 'mx' ||
    detectedBy === 'autoconfig' ||
    detectedBy === 'srv' ||
    detectedBy === 'probe' ||
    smtpProbed;
  const result: ResolvedEndpoints = { imap, smtp, detectedBy, heuristic };
  if (found.provider) result.provider = found.provider;
  if (found.candidates && found.candidates.length > 0) result.candidates = found.candidates;
  if (heuristic) {
    log.warn(
      `Mail server for ${ctx.domain} was guessed from DNS/published data (${smtpProbed ? 'probe-smtp' : detectedBy}): ${imap.host}:${imap.port}. ` +
        'The mailbox password is sent to that host. Pin the server with imap.host / smtp.host in the config file or MPW_IMAP_HOST / MPW_SMTP_HOST to be safe.',
      {
        domain: ctx.domain,
        detectedBy,
        imap: `${imap.host}:${imap.port}`,
        ...(smtpProbed && smtp ? { smtp: `${smtp.host}:${smtp.port}` } : {}),
      },
    );
  }
  log.info('endpoints resolved', {
    domain: ctx.domain,
    detectedBy,
    provider: result.provider?.id,
    imap: `${imap.host}:${imap.port}/${imap.security}`,
    smtp: smtp ? `${smtp.host}:${smtp.port}/${smtp.security}` : null,
  });
  return result;
}

/** A known provider: fixed endpoints, or probing when the host is per customer. */
async function fromProvider(
  ctx: Ctx,
  p: ProviderRecord,
  detectedBy: DetectedBy,
): Promise<ResolvedEndpoints | null> {
  if (!p.supported) throw unsupportedError(p);
  if (p.imap) return finish(ctx, detectedBy, { imap: p.imap, smtp: p.smtp, provider: p });
  // Per-customer host (e.g. wedos): continue with probing imap.<domain> and friends.
  const probed = await probeImap(ctx);
  if (!probed) return null;
  return finish(ctx, 'probe', {
    imap: probed.imap,
    smtp: p.smtp,
    provider: p,
    candidates: probed.candidates,
  });
}

function failure(ctx: Ctx, tried: string[], provider?: ProviderRecord): MpwError {
  const hostList = tried.length > 0 ? ` Tried: ${tried.join(', ')} (ports 993/143).` : '';
  const refused =
    ctx.rejected.length > 0
      ? ` Ignored (resolve to private or non-public addresses): ${unique(ctx.rejected).slice(0, 5).join(', ')}.`
      : '';
  const note = provider ? ` ${provider.name}: ${provider.notes.en}` : '';
  return new MpwError(
    'config',
    `Could not detect IMAP settings for ${ctx.domain}.${hostList}${refused}${note}`,
    {
      hint:
        'Set the server explicitly: MPW_IMAP_HOST / MPW_IMAP_PORT (and MPW_SMTP_HOST / MPW_SMTP_PORT), or "imap": { "host": ... } in the config file, ' +
        'or pick a provider with MPW_PROVIDER / "provider". Auto-detection never uses private-network hosts; an internal server must be set explicitly. ' +
        'If the server uses a self-signed certificate, set "insecureTls": true together with imap.host (and smtp.host) only after checking it. ' +
        'Run `mpw-ai providers` to list known providers.',
    },
  );
}

export async function resolveEndpoints(
  account: AccountConfig,
  deps: DetectDeps = defaultDetectDeps(),
): Promise<ResolvedEndpoints> {
  const domain = account.email
    .slice(account.email.lastIndexOf('@') + 1)
    .trim()
    .toLowerCase();
  if (!DOMAIN_RE.test(domain)) {
    throw new MpwError('config', `Cannot derive a mail domain from "${account.email}".`);
  }
  const ctx: Ctx = { account, deps, domain, publicHosts: new Map(), rejected: [] };
  const explicitProvider = account.provider
    ? deps.registry.find((p) => p.id === account.provider?.toLowerCase())
    : undefined;
  if (account.provider && !explicitProvider) {
    throw new MpwError('config', `Unknown provider "${account.provider}".`, {
      hint: `Known providers: ${deps.registry.map((p) => p.id).join(', ')}. Run \`mpw-ai providers\`.`,
    });
  }

  // 1a. Explicit IMAP host.
  if (account.imap?.host) {
    const imap = applyOverride('imap', null, account.imap);
    if (!imap) throw new MpwError('config', 'imap.host is invalid.');
    // The user's own choice: exempt from the public-address check (also when it is reused as an SMTP candidate).
    ctx.publicHosts.set(imap.host, true);
    if (explicitProvider && !explicitProvider.supported) throw unsupportedError(explicitProvider);
    return finish(ctx, 'explicit-host', {
      imap,
      smtp: explicitProvider?.smtp ?? null,
      ...(explicitProvider ? { provider: explicitProvider } : {}),
    });
  }

  // 1b. Explicit provider.
  if (explicitProvider) {
    const r = await fromProvider(ctx, explicitProvider, 'explicit-provider');
    if (r) return r;
    throw failure(ctx, [`imap.${domain}`, `mail.${domain}`], explicitProvider);
  }

  // 2. E-mail domain listed in a registry record.
  const byDomain = deps.registry.find((p) => p.match.domains.some((d) => d.toLowerCase() === domain));
  if (byDomain) {
    const r = await fromProvider(ctx, byDomain, 'domain');
    if (r) return r;
    throw failure(ctx, [`imap.${domain}`, `mail.${domain}`], byDomain);
  }

  // 3. MX host matches a registry mxPatterns regex.
  for (const { exchange } of await getMx(ctx)) {
    const byMx = deps.registry.find((p) => matchesMx(p, exchange));
    if (byMx) {
      const r = await fromProvider(ctx, byMx, 'mx');
      if (r) return r;
      throw failure(ctx, [`imap.${domain}`, `mail.${domain}`], byMx);
    }
  }

  // 4. Mozilla autoconfig.
  const auto = await safe(() => deps.fetchAutoconfig(domain, account.email), null, 'autoconfig');
  if (auto?.imap && (await isPublicHost(ctx, auto.imap.host))) {
    const smtp = auto.smtp && (await isPublicHost(ctx, auto.smtp.host)) ? auto.smtp : null;
    return finish(ctx, 'autoconfig', { imap: auto.imap, smtp });
  }

  // 5. SRV (RFC 6186).
  const imapSrv = await safe(() => deps.resolveSrv(`_imaps._tcp.${domain}`), [], 'SRV _imaps');
  const imapTarget = await pickSrv(ctx, imapSrv, 'imap');
  if (imapTarget) {
    const smtpSrv = await pickSrv(
      ctx,
      await safe(() => deps.resolveSrv(`_submissions._tcp.${domain}`), [], 'SRV _submissions'),
      'smtp',
    );
    return finish(ctx, 'srv', {
      imap: { host: imapTarget.host, port: imapTarget.port, security: 'tls' },
      smtp: smtpSrv ? { host: smtpSrv.host, port: smtpSrv.port, security: 'tls' } : null,
    });
  }

  // 6. Probing.
  const probed = await probeImap(ctx);
  if (probed) {
    return finish(ctx, 'probe', { imap: probed.imap, smtp: null, candidates: probed.candidates });
  }
  throw failure(
    ctx,
    unique([`imap.${domain}`, `mail.${domain}`, ...(await getMx(ctx)).map((r) => r.exchange)]),
  );
}

/**
 * Lowest priority first, highest weight first; the "." target means "service not available". Targets on
 * unusual ports or resolving to non-public addresses are skipped.
 */
async function pickSrv(
  ctx: Ctx,
  records: { name: string; port: number; priority: number; weight: number }[],
  kind: Kind,
): Promise<{ host: string; port: number } | null> {
  const sorted = [...records].sort((a, b) => a.priority - b.priority || b.weight - a.weight);
  const allowedPorts = SRV_PORTS[kind];
  for (const r of sorted.slice(0, 10)) {
    const host = stripDot(r.name);
    if (host !== '' && HOST_RE.test(host) && allowedPorts.has(r.port) && (await isPublicHost(ctx, host))) {
      return { host, port: r.port };
    }
  }
  return null;
}
