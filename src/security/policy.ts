import { MpwError } from '../errors.js';
import type { AccountConfig, Limits, Permission } from '../config/schema.js';

/** `read` is always granted; everything else must be listed in the account's permissions. */
export function hasPermission(account: AccountConfig, p: Permission): boolean {
  if (p === 'read') return true;
  return account.permissions.includes(p);
}

// ---------------------------------------------------------------------------------------------
// Folders
// ---------------------------------------------------------------------------------------------

function globToRegExp(pattern: string): RegExp {
  const source = pattern
    .normalize('NFC')
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\/]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${source}$`, 'i');
}

function lastSegment(path: string): string {
  const i = Math.max(path.lastIndexOf('/'), path.lastIndexOf('.'));
  return i >= 0 ? path.slice(i + 1) : path;
}

/** Full path and last segment (allow rules). */
function allowCandidates(path: string): string[] {
  return [path, lastSegment(path)];
}

// Folder hierarchies use '/' or '.' as delimiter depending on the server; the delimiter is not known here,
// so both always split (deny is the safe direction: it can only block more).
const MAX_DENY_SEGMENTS = 32;

/** Splits on '/' and '.', drops empty segments. */
function segmentsOf(path: string): string[] {
  return path.split(/[/.]/).filter((x) => x !== '');
}

/**
 * Deny candidates: the full path, every ancestor prefix, every single segment and every run of consecutive
 * segments (so `Secret`, `INBOX/Secret/child`, `INBOX.Secret.child` and `A/Secret/b/c` are all caught by a
 * deny entry `Secret`, and a deny entry `A/B` also matches `X/A/B/Y`). Delimiters are normalised to '/'
 * in the candidates and in the deny pattern. Null: too many segments to check (denied).
 */
function denyCandidates(path: string): string[] | null {
  const segs = segmentsOf(path);
  if (segs.length > MAX_DENY_SEGMENTS) return null;
  const out = new Set<string>();
  for (let i = 0; i < segs.length; i++) {
    for (let j = i + 1; j <= segs.length; j++) out.add(segs.slice(i, j).join('/'));
  }
  return [...out].filter((c) => c.length > 0);
}

/**
 * `*` globs, case-insensitive, NFC-normalised. Allow patterns are matched against the full path and the last
 * path segment. Deny wins over allow and matches the full path, any ancestor, any single segment or run of
 * segments (split on both '/' and '.'), so a denied folder is denied at any depth. INBOX is allowed unless
 * explicitly denied.
 */
export function isFolderAllowed(account: AccountConfig, rawPath: string): boolean {
  if (rawPath.length === 0 || /[\r\n\0]/.test(rawPath)) return false;
  const path = rawPath.normalize('NFC');
  const candidates = denyCandidates(path);
  if (candidates === null) return false;
  const denied = account.folders.deny.some((pat) => {
    const re = globToRegExp(pat.replace(/\./g, '/'));
    return candidates.some((c) => re.test(c));
  });
  if (denied) return false;
  if (path.toUpperCase() === 'INBOX') return true;
  return account.folders.allow.some((pat) => {
    const re = globToRegExp(pat);
    return allowCandidates(path).some((c) => re.test(c));
  });
}

export function assertFolderAllowed(account: AccountConfig, path: string): void {
  if (!isFolderAllowed(account, path)) {
    throw new MpwError(
      'folder_denied',
      `Folder "${path.slice(0, 200)}" is not allowed by the account's folder policy.`,
      {
        hint: 'Adjust folders.allow / folders.deny in the MPW AI config if this folder should be accessible.',
      },
    );
  }
}

// ---------------------------------------------------------------------------------------------
// Rate limiting
// ---------------------------------------------------------------------------------------------

export class TokenBucket {
  private tokens: number;
  private last: number;

  constructor(
    private readonly capacity: number,
    private readonly refillPerMs: number,
    private readonly now: () => number = Date.now,
  ) {
    this.tokens = capacity;
    this.last = now();
  }

  tryTake(n = 1): boolean {
    const t = this.now();
    const elapsed = Math.max(0, t - this.last);
    this.last = Math.max(this.last, t);
    this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillPerMs);
    if (n > this.tokens) return false;
    this.tokens -= n;
    return true;
  }
}

export class RateLimiter {
  private readonly buckets = new Map<string, TokenBucket>();

  constructor(
    private readonly perMinute: number,
    private readonly now: () => number = Date.now,
  ) {}

  check(key: string): void {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = new TokenBucket(this.perMinute, this.perMinute / 60_000, this.now);
      this.buckets.set(key, bucket);
    }
    if (!bucket.tryTake(1)) {
      throw new MpwError('rate_limited', `Too many tool calls (limit ${this.perMinute} per minute).`, {
        hint: 'Wait a few seconds and try again.',
      });
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Recipients
// ---------------------------------------------------------------------------------------------

// Conservative: plain ASCII dot-atom local part, LDH domain labels with at least one dot. No quoted
// local parts, no display names, no IP literals, no IDN (use punycode).
const ADDRESS_RE =
  /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

function checkAddress(raw: string): string {
  if (typeof raw !== 'string' || /[\r\n]/.test(raw)) {
    throw new MpwError('permission_denied', 'Recipient address contains a line break and was rejected.');
  }
  const addr = raw.trim();
  const at = addr.lastIndexOf('@');
  if (addr.length > 254 || at < 1 || at > 64 || !ADDRESS_RE.test(addr)) {
    throw new MpwError(
      'permission_denied',
      `Recipient "${addr.slice(0, 100)}" is not a valid plain e-mail address.`,
      {
        hint: 'Use a bare address such as user@example.test (ASCII/punycode domain, no display name).',
      },
    );
  }
  return addr;
}

/**
 * Validates recipients of an outgoing message: syntax (no CR/LF anywhere), to+cc <= maxRecipients and the
 * optional domain allow-list (exact domain, case-insensitive; an empty list allows nothing).
 */
export function checkRecipients(to: string[], cc: string[], limits: Limits, allowedDomains?: string[]): void {
  const all = [...to, ...cc];
  if (all.length === 0) {
    throw new MpwError('limit_exceeded', 'At least one recipient is required.');
  }
  if (all.length > limits.maxRecipients) {
    throw new MpwError(
      'limit_exceeded',
      `Too many recipients (${all.length}); the limit is ${limits.maxRecipients}.`,
    );
  }
  const allowed = allowedDomains?.map((d) => d.trim().replace(/^@/, '').toLowerCase());
  for (const raw of all) {
    const addr = checkAddress(raw);
    if (allowed) {
      const domain = addr.slice(addr.lastIndexOf('@') + 1).toLowerCase();
      if (!allowed.includes(domain)) {
        throw new MpwError(
          'permission_denied',
          `Recipient domain "${domain}" is not in allowedRecipientDomains.`,
          {
            hint: 'Add the domain to allowedRecipientDomains in the account config if sending there is intended.',
          },
        );
      }
    }
  }
}
