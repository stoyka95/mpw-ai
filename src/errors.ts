export type ErrorCategory =
  | 'config'
  | 'auth_failed'
  | 'imap_disabled'
  | 'app_password_required'
  | 'oauth_required'
  | 'too_many_attempts'
  | 'tls_certificate'
  | 'dns'
  | 'connection_refused'
  | 'timeout'
  | 'stale_id'
  | 'invalid_id'
  | 'permission_denied'
  | 'folder_denied'
  | 'rate_limited'
  | 'not_found'
  | 'unsupported'
  | 'limit_exceeded'
  | 'unknown';

export const ERROR_CATEGORIES: readonly ErrorCategory[] = [
  'config',
  'auth_failed',
  'imap_disabled',
  'app_password_required',
  'oauth_required',
  'too_many_attempts',
  'tls_certificate',
  'dns',
  'connection_refused',
  'timeout',
  'stale_id',
  'invalid_id',
  'permission_denied',
  'folder_denied',
  'rate_limited',
  'not_found',
  'unsupported',
  'limit_exceeded',
  'unknown',
];

export class MpwError extends Error {
  readonly category: ErrorCategory;
  readonly hint?: string;

  constructor(category: ErrorCategory, message: string, opts?: { hint?: string; cause?: unknown }) {
    super(message, opts?.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'MpwError';
    this.category = category;
    if (opts?.hint !== undefined) this.hint = opts.hint;
  }
}

const TLS_CODES = new Set([
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
]);

/** Collects every string that may describe the failure (codes, messages, server response text). */
function describe(err: unknown): { codes: string[]; text: string } {
  const codes: string[] = [];
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let cur: unknown = err;
  for (let depth = 0; depth < 5 && cur && typeof cur === 'object' && !seen.has(cur); depth++) {
    seen.add(cur);
    const e = cur as Record<string, unknown>;
    for (const key of ['code', 'responseStatus', 'serverResponseCode']) {
      if (typeof e[key] === 'string') codes.push(e[key] as string);
    }
    // Deliberately NOT 'executedCommand': imapflow may include a LOGIN command with the password.
    for (const key of ['message', 'response', 'responseText']) {
      if (typeof e[key] === 'string') parts.push(e[key] as string);
    }
    if (e['authenticationFailed'] === true) codes.push('AUTHENTICATIONFAILED');
    cur = e['cause'];
  }
  if (typeof err === 'string') parts.push(err);
  return { codes, text: parts.join(' | ') };
}

/** Maps imapflow / nodemailer / node net errors onto an MpwError. Never throws. */
export function classifyError(err: unknown): MpwError {
  if (err instanceof MpwError) return err;

  const { codes, text } = describe(err);
  const upper = codes.map((c) => c.toUpperCase());
  const has = (code: string): boolean => upper.includes(code);
  const lower = text.toLowerCase();
  const wrap = (category: ErrorCategory): MpwError =>
    new MpwError(category, text || 'Unknown error', { cause: err });

  if (has('ENOTFOUND') || has('EAI_AGAIN') || has('EAI_NODATA')) return wrap('dns');
  if (has('ECONNREFUSED')) return wrap('connection_refused');
  if (has('ETIMEDOUT') || has('ESOCKET_TIMEOUT') || has('ETIMEOUT') || has('ECONNTIMEOUT')) {
    return wrap('timeout');
  }
  if (upper.some((c) => TLS_CODES.has(c) || c.startsWith('CERT_')) || /certificate|altnames/i.test(text)) {
    return wrap('tls_certificate');
  }
  // Check specific auth-related causes before the generic auth failure.
  if (/application-specific password|app password|app-specific password/i.test(text)) {
    return wrap('app_password_required');
  }
  if (/imap access is disabled|imap is disabled|imap[^|]*not enabled/i.test(text)) {
    return wrap('imap_disabled');
  }
  if (lower.includes('too many')) return wrap('too_many_attempts');
  if (
    has('AUTHENTICATIONFAILED') ||
    has('EAUTH') ||
    /authenticationfailed|authentication failed/i.test(text)
  ) {
    return wrap('auth_failed');
  }
  if (/timed? ?out/i.test(text)) return wrap('timeout');
  return wrap('unknown');
}
