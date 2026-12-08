import dns from 'node:dns';
import { XMLParser } from 'fast-xml-parser';
import { log } from '../log.js';
import { isPublicAddress, looksLikeIpLiteral } from './netguard.js';
import type { Endpoint, Security } from '../config/schema.js';

export interface AutoconfigResult {
  imap?: Endpoint;
  smtp?: Endpoint;
  username?: string;
}

const FETCH_TIMEOUT_MS = 5000;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_REDIRECTS = 3;
/** Ports a published autoconfig may name (IMAP 993/143, submission 465/587/25); anything else is a port scan. */
const ALLOWED_PORTS: Record<'imap' | 'smtp', ReadonlySet<number>> = {
  imap: new Set([993, 143]),
  smtp: new Set([465, 587, 25]),
};
const HOST_RE = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i;
const DOMAIN_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseTagValue: false, // keep ports/hosts as strings; we validate ourselves
  trimValues: true,
  processEntities: true,
  isArray: (name) => name === 'incomingServer' || name === 'outgoingServer',
});

type Node = Record<string, unknown>;

const isNode = (v: unknown): v is Node => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): string | undefined =>
  typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : undefined;

function substitute(value: string, email: string): string {
  const at = email.lastIndexOf('@');
  const local = at >= 0 ? email.slice(0, at) : email;
  const domain = at >= 0 ? email.slice(at + 1) : '';
  return value
    .replace(/%EMAILADDRESS%/g, email)
    .replace(/%EMAILLOCALPART%/g, local)
    .replace(/%EMAILDOMAIN%/g, domain);
}

function socketSecurity(raw: string | undefined): Security | null {
  const v = raw?.toUpperCase();
  if (v === 'SSL' || v === 'TLS') return 'tls';
  if (v === 'STARTTLS') return 'starttls';
  return null; // plain (or unknown) is ignored
}

interface Candidate {
  endpoint: Endpoint;
  username?: string;
}

/** Picks the first usable server of a type, preferring implicit TLS over STARTTLS. */
function pickServer(servers: unknown, type: string, email: string): Candidate | undefined {
  if (!Array.isArray(servers)) return undefined;
  const candidates: Candidate[] = [];
  for (const s of servers) {
    if (!isNode(s) || text(s['@_type'])?.toLowerCase() !== type) continue;
    const security = socketSecurity(text(s['socketType']));
    const hostRaw = text(s['hostname']);
    const portRaw = text(s['port']);
    if (!security || !hostRaw || !portRaw || !/^\d+$/.test(portRaw)) continue;
    const host = substitute(hostRaw, email).toLowerCase();
    const port = Number(portRaw);
    if (!HOST_RE.test(host) || looksLikeIpLiteral(host)) continue;
    if (!ALLOWED_PORTS[type === 'imap' ? 'imap' : 'smtp'].has(port)) continue;
    const userRaw = text(s['username']);
    const username = userRaw ? substitute(userRaw, email) : undefined;
    candidates.push({ endpoint: { host, port, security }, ...(username ? { username } : {}) });
  }
  return candidates.find((c) => c.endpoint.security === 'tls') ?? candidates[0];
}

/** Parses a Mozilla autoconfig (config-v1.1.xml). Returns null when nothing usable was found. */
export function parseAutoconfigXml(xml: string, email: string): AutoconfigResult | null {
  // Reject DOCTYPE declarations defensively to prevent custom XML entity expansion.
  if (/<!doctype\b/i.test(xml)) return null;
  let doc: unknown;
  try {
    doc = parser.parse(xml);
  } catch {
    return null;
  }
  if (!isNode(doc) || !isNode(doc['clientConfig'])) return null;
  const providers = doc['clientConfig']['emailProvider'];
  const provider = Array.isArray(providers) ? providers[0] : providers;
  if (!isNode(provider)) return null;

  const imap = pickServer(provider['incomingServer'], 'imap', email);
  const smtp = pickServer(provider['outgoingServer'], 'smtp', email);
  if (!imap && !smtp) return null;
  const username = imap?.username ?? smtp?.username;
  return {
    ...(imap ? { imap: imap.endpoint } : {}),
    ...(smtp ? { smtp: smtp.endpoint } : {}),
    ...(username ? { username } : {}),
  };
}

async function readCapped(res: Response): Promise<string | null> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!res.body) {
    const t = await res.text();
    return Buffer.byteLength(t) > MAX_BODY_BYTES ? null : t;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

type LookupHost = (host: string) => Promise<string[]>;

async function defaultLookupHost(host: string): Promise<string[]> {
  const rows = await dns.promises.lookup(host, { all: true, verbatim: true });
  return rows.map((r) => r.address);
}

/** Validates that an autoconfig URL (initial or redirect) is HTTPS on port 443 and resolves only to public IPs. */
async function isSafeAutoconfigUrl(rawUrl: string, lookupHost?: LookupHost): Promise<boolean> {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  if (u.port !== '' && u.port !== '443') return false;
  const host = u.hostname.toLowerCase();
  if (!host || looksLikeIpLiteral(host)) return false;
  if (lookupHost) {
    try {
      const addresses = await lookupHost(host);
      if (addresses.length === 0 || !addresses.every(isPublicAddress)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/** GET with manual redirects; every hop must be https on port 443 to a public host. Returns the body or null. */
async function getXml(url: string, fetchFn: typeof fetch, lookupHost?: LookupHost): Promise<string | null> {
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!(await isSafeAutoconfigUrl(current, lookupHost))) return null;
    const res = await fetchFn(current, {
      redirect: 'manual',
      signal,
      headers: { accept: 'text/xml, application/xml', 'user-agent': 'mpw-ai' },
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      await res.body?.cancel().catch(() => undefined);
      if (!loc) return null;
      current = new URL(loc, current).toString();
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return null;
    }
    return readCapped(res);
  }
  return null;
}

export function autoconfigUrls(domain: string): string[] {
  return [
    `https://autoconfig.${domain}/mail/config-v1.1.xml`,
    `https://${domain}/.well-known/autoconfig/mail/config-v1.1.xml`,
    `https://autoconfig.thunderbird.net/v1.1/${domain}`,
  ];
}

/** Tries the three autoconfig locations in order (Plan 5.1 step 4). HTTPS only, 5 s each, 256 KB cap. */
export async function fetchAutoconfig(
  domain: string,
  email: string,
  fetchFn: typeof fetch = fetch,
  lookupHost?: LookupHost,
): Promise<{ result: AutoconfigResult; url: string } | null> {
  const d = domain.trim().toLowerCase();
  if (!DOMAIN_RE.test(d)) return null;
  const resolveHost = lookupHost ?? (fetchFn === fetch ? defaultLookupHost : undefined);
  for (const url of autoconfigUrls(d)) {
    try {
      const xml = await getXml(url, fetchFn, resolveHost);
      if (xml === null) continue;
      const result = parseAutoconfigXml(xml, email);
      if (result) return { result, url };
    } catch (err) {
      log.debug('autoconfig fetch failed', { url, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return null;
}
