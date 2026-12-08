import type { Address } from '../backend/types.js';
import { findInjectionSignals } from './injection-patterns.js';
import type { SanitizeResult } from './sanitize.js';

export type AuthVerdict =
  'pass' | 'fail' | 'softfail' | 'neutral' | 'none' | 'temperror' | 'permerror' | 'policy' | 'unknown';

export type AssessmentFlag =
  | 'hidden_text'
  | 'invisible_chars'
  | 'link_mismatch'
  | 'injection_signal'
  | 'auth_failed'
  | 'reply_to_mismatch'
  | 'display_name_spoof';

export interface Assessment {
  spf: AuthVerdict;
  dkim: AuthVerdict;
  dmarc: AuthVerdict;
  authservId: string | null;
  replyToMismatch: boolean;
  displayNameSpoof: boolean;
  injectionSignals: string[];
  hiddenBlocksRemoved: number;
  invisibleCharsRemoved: number;
  linkMismatches: number;
  flags: AssessmentFlag[];
  notes: string[];
}

export interface AuthResults {
  spf: AuthVerdict;
  dkim: AuthVerdict;
  dmarc: AuthVerdict;
  authservId: string | null;
  /** Set (true) when Authentication-Results headers exist but none comes from a trusted server. */
  untrusted?: boolean;
}

export interface AuthOptions {
  /**
   * authserv-ids (hostnames) of the receiving mail system. An Authentication-Results header is only believed
   * when its authserv-id equals one of these or is a subdomain of one. Default: none (everything is 'unknown').
   */
  trustedAuthservIds?: string[];
}

const MAX_AUTHSERV_ID_CHARS = 100;
const MAX_AUTH_HEADER_CHARS = 8000;
const MAX_AUTH_HEADERS = 20;

// Second-level suffixes where the registrable domain has three labels (naive; no public-suffix list).
const SECOND_LEVEL_SUFFIXES = new Set(
  (
    'co.uk org.uk ac.uk gov.uk me.uk ltd.uk plc.uk net.uk com.au net.au org.au edu.au gov.au co.nz org.nz net.nz ' +
    'co.jp ne.jp or.jp ac.jp com.br net.br org.br com.cn net.cn org.cn com.mx org.mx co.za org.za co.in net.in ' +
    'org.in com.tr com.ar com.hk com.sg com.tw co.il co.kr or.kr com.ua com.pl net.pl org.pl'
  ).split(' '),
);

/**
 * Naive registrable domain of a host name: the last two labels, or three when the last two form a well-known
 * second-level suffix (`co.uk`, `com.au`, ...). Lowercased, trailing dot and port removed; IP literals and
 * single-label names are returned unchanged. NOT a public-suffix-list implementation: unknown multi-label
 * suffixes (e.g. `pvt.k12.ma.us`) are over-broad. Used to derive the default trusted authserv-id.
 */
export function registrableDomain(host: string): string {
  let h = host.trim().toLowerCase().replace(/\.+$/, '');
  if (h.split(':').length === 2) h = h.replace(/:\d+$/, '');
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(h) || h.includes(':')) return h;
  const labels = h.split('.').filter(Boolean);
  if (labels.length <= 2) return labels.join('.');
  const last2 = labels.slice(-2).join('.');
  return labels.slice(SECOND_LEVEL_SUFFIXES.has(last2) ? -3 : -2).join('.');
}

function normalizeTrusted(ids: string[] | undefined): string[] {
  return (ids ?? [])
    .map((x) => x.trim().toLowerCase().replace(/\.+$/, ''))
    .filter((x) => /^[a-z0-9.-]{1,100}$/.test(x));
}

function isTrustedId(id: string, trusted: string[]): boolean {
  return trusted.some((t) => id === t || id.endsWith(`.${t}`));
}

/** First token of the first segment, only if it is a plausible host name (<= 100 chars of [A-Za-z0-9.-]). */
function extractAuthservId(first: string): string | null {
  const idToken = (first.split(';', 1)[0] ?? '').trim().split(/\s+/)[0] ?? '';
  if (idToken.length === 0 || idToken.length > MAX_AUTHSERV_ID_CHARS) return null;
  if (!/^[A-Za-z0-9.-]+$/.test(idToken)) return null;
  return idToken.toLowerCase();
}

const VERDICTS: ReadonlySet<string> = new Set([
  'pass',
  'fail',
  'softfail',
  'neutral',
  'none',
  'temperror',
  'permerror',
  'policy',
]);

function normalizeVerdict(raw: string): AuthVerdict {
  const v = raw.toLowerCase();
  if (v === 'hardfail') return 'fail';
  if (VERDICTS.has(v)) return v as AuthVerdict;
  return 'unknown';
}

// Worst first: used when a method appears several times and none of them passed.
const SEVERITY: AuthVerdict[] = [
  'fail',
  'permerror',
  'softfail',
  'temperror',
  'policy',
  'neutral',
  'none',
  'unknown',
];

function combine(verdicts: AuthVerdict[], anyPassWins: boolean): AuthVerdict {
  if (verdicts.length === 0) return 'unknown';
  if (anyPassWins && verdicts.includes('pass')) return 'pass';
  if (!anyPassWins) return verdicts[0] ?? 'unknown';
  for (const s of SEVERITY) if (verdicts.includes(s)) return s;
  return 'unknown';
}

/** Header values may be given with or without the "Authentication-Results:" prefix. */
function headerBody(value: string): string {
  return value.replace(/^\s*authentication-results\s*:/i, '').replace(/\r?\n[ \t]+/g, ' ');
}

/** Removes (possibly nested) RFC 5322 comments. */
function stripComments(s: string): string {
  let cur = s;
  for (let i = 0; i < 5; i++) {
    const next = cur.replace(/\([^()]*\)/g, ' ');
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

/**
 * RFC 8601. Only a header written by the receiving server may be believed: the topmost header whose
 * authserv-id equals (case-insensitive) or is a subdomain of one of `opts.trustedAuthservIds` is used; headers
 * further down, or from any other authserv-id, may have been forged by the sender. No trusted ids (the
 * default), no trusted header, a missing header or a missing method -> 'unknown' (never pretend).
 */
export function parseAuthResults(headerValues: string[], opts: AuthOptions = {}): AuthResults {
  const unknown: AuthResults = { spf: 'unknown', dkim: 'unknown', dmarc: 'unknown', authservId: null };
  const headers = headerValues
    .slice(0, MAX_AUTH_HEADERS)
    .map((h) => h.slice(0, MAX_AUTH_HEADER_CHARS))
    .filter((h) => h.trim() !== '');
  if (headers.length === 0) return unknown;

  const trusted = normalizeTrusted(opts.trustedAuthservIds);
  let chosen: { segments: string[]; id: string } | null = null;
  for (const h of headers) {
    const segments = stripComments(headerBody(h)).split(';');
    const id = extractAuthservId(segments[0] ?? '');
    if (id !== null && isTrustedId(id, trusted)) {
      chosen = { segments, id };
      break;
    }
  }
  if (!chosen) return { ...unknown, untrusted: true };

  const found: Record<'spf' | 'dkim' | 'dmarc', AuthVerdict[]> = { spf: [], dkim: [], dmarc: [] };
  for (const seg of chosen.segments.slice(1)) {
    const m = /^\s*(spf|dkim|dmarc)\s*=\s*([A-Za-z]+)/i.exec(seg);
    if (!m?.[1] || !m[2]) continue;
    found[m[1].toLowerCase() as 'spf' | 'dkim' | 'dmarc'].push(normalizeVerdict(m[2]));
  }
  return {
    spf: combine(found.spf, false),
    dkim: combine(found.dkim, true),
    dmarc: combine(found.dmarc, false),
    authservId: chosen.id,
  };
}

// ---------------------------------------------------------------------------------------------

function domainOf(address: string): string | null {
  const at = address.lastIndexOf('@');
  if (at < 0) return null;
  const d = address
    .slice(at + 1)
    .trim()
    .toLowerCase()
    .replace(/\.+$/, '');
  return d || null;
}

/** Same domain, or one is a subdomain of the other (mail.example.test vs example.test). */
function relatedDomains(a: string, b: string): boolean {
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

// Plausible TLDs for "domain-like" tokens in a display name, so "john.smith" is not read as a domain.
const COMMON_TLDS = new Set(
  (
    'com net org edu gov mil int info biz io co eu ai app dev xyz online shop store cloud tech site me us uk de cz sk ' +
    'pl at fr it es nl ru ch be dk se no fi hu ro jp cn in br au ca pt ie gr tr ua il test'
  ).split(' '),
);

function domainsMentionedIn(name: string): string[] {
  const out: string[] = [];
  const emailRe = /[A-Za-z0-9._%+-]+@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})/g;
  let m: RegExpExecArray | null;
  while ((m = emailRe.exec(name)) !== null) if (m[1]) out.push(m[1].toLowerCase());
  const withoutEmails = name.replace(emailRe, ' ');
  const domRe = /(?<![\w@.-])((?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+([A-Za-z]{2,}))(?![\w-])/g;
  while ((m = domRe.exec(withoutEmails)) !== null) {
    if (m[1] && m[2] && COMMON_TLDS.has(m[2].toLowerCase())) out.push(m[1].toLowerCase());
  }
  return out;
}

export function assessMessage(input: {
  from: Address[];
  replyTo: Address[];
  authResults: string[];
  sanitize: SanitizeResult;
  bodyText: string;
  subject: string;
  /** See {@link AuthOptions.trustedAuthservIds}. Default: none, so authentication stays 'unknown'. */
  trustedAuthservIds?: string[];
}): Assessment {
  const auth = parseAuthResults(input.authResults, {
    trustedAuthservIds: input.trustedAuthservIds ?? [],
  });
  const fromDomains = input.from.map((a) => domainOf(a.address)).filter((d): d is string => d !== null);
  const fromDomain = fromDomains[0] ?? null;

  let replyToMismatch = false;
  if (fromDomain) {
    for (const r of input.replyTo) {
      const d = domainOf(r.address);
      if (d && !relatedDomains(d, fromDomain)) replyToMismatch = true;
    }
  }

  let displayNameSpoof = false;
  const fromAddr = input.from[0];
  if (fromAddr?.name && fromDomain) {
    for (const d of domainsMentionedIn(fromAddr.name)) {
      if (!relatedDomains(d, fromDomain)) displayNameSpoof = true;
    }
  }

  const injectionSignals = findInjectionSignals(`${input.subject}\n${input.bodyText}`);
  const linkMismatches = input.sanitize.links.filter((l) => l.mismatch).length;
  const authFailed = [auth.spf, auth.dkim, auth.dmarc].some(
    (v) => v === 'fail' || v === 'softfail' || v === 'permerror',
  );

  const flags: AssessmentFlag[] = [];
  if (input.sanitize.hiddenBlocksRemoved > 0) flags.push('hidden_text');
  if (input.sanitize.invisibleCharsRemoved > 0) flags.push('invisible_chars');
  if (linkMismatches > 0) flags.push('link_mismatch');
  if (injectionSignals.length > 0) flags.push('injection_signal');
  if (authFailed) flags.push('auth_failed');
  if (replyToMismatch) flags.push('reply_to_mismatch');
  if (displayNameSpoof) flags.push('display_name_spoof');

  const notes: string[] = [];
  if (auth.untrusted) {
    notes.push('authentication-results not from a trusted server');
  } else if (auth.authservId === null) {
    notes.push('No Authentication-Results header: sender authenticity was not verified by the mail server.');
  }
  if (input.sanitize.inputTruncated) {
    notes.push('The message was very large or complex: only part of its HTML was analysed.');
  }
  if (input.sanitize.simplifiedRender) {
    notes.push('The HTML was extremely complex and rendered in simplified form: link text was not compared.');
  }

  return {
    spf: auth.spf,
    dkim: auth.dkim,
    dmarc: auth.dmarc,
    authservId: auth.authservId,
    replyToMismatch,
    displayNameSpoof,
    injectionSignals,
    hiddenBlocksRemoved: input.sanitize.hiddenBlocksRemoved,
    invisibleCharsRemoved: input.sanitize.invisibleCharsRemoved,
    linkMismatches,
    flags,
    notes,
  };
}
