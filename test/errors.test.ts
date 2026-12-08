import { describe, expect, it } from 'vitest';
import { classifyError, ERROR_CATEGORIES, MpwError, type ErrorCategory } from '../src/errors.js';
import { MESSAGES, t } from '../src/i18n.js';

function withCode(code: string, message = 'boom'): Error {
  return Object.assign(new Error(message), { code });
}

describe('MpwError', () => {
  it('carries category, hint and cause', () => {
    const cause = new Error('root');
    const e = new MpwError('config', 'bad', { hint: 'fix it', cause });
    expect(e).toBeInstanceOf(Error);
    expect(e.category).toBe('config');
    expect(e.hint).toBe('fix it');
    expect(e.cause).toBe(cause);
    expect(e.name).toBe('MpwError');
  });
});

describe('classifyError', () => {
  const cases: [string, unknown, ErrorCategory][] = [
    ['ENOTFOUND', withCode('ENOTFOUND', 'getaddrinfo ENOTFOUND imap.example.test'), 'dns'],
    ['ECONNREFUSED', withCode('ECONNREFUSED'), 'connection_refused'],
    ['ETIMEDOUT', withCode('ETIMEDOUT'), 'timeout'],
    ['CERT_HAS_EXPIRED', withCode('CERT_HAS_EXPIRED'), 'tls_certificate'],
    ['ERR_TLS_CERT_ALTNAME_INVALID', withCode('ERR_TLS_CERT_ALTNAME_INVALID'), 'tls_certificate'],
    ['DEPTH_ZERO_SELF_SIGNED_CERT', withCode('DEPTH_ZERO_SELF_SIGNED_CERT'), 'tls_certificate'],
    [
      'imapflow authenticationFailed',
      Object.assign(new Error('Command failed'), { authenticationFailed: true }),
      'auth_failed',
    ],
    ['AUTHENTICATIONFAILED text', new Error('[AUTHENTICATIONFAILED] Invalid credentials'), 'auth_failed'],
    [
      'app password in response text',
      Object.assign(new Error('Command failed'), {
        authenticationFailed: true,
        responseText: 'Application-specific password required',
      }),
      'app_password_required',
    ],
    ['app password short', new Error('You need an app password'), 'app_password_required'],
    ['IMAP disabled', new Error('IMAP access is disabled for your domain'), 'imap_disabled'],
    ['not enabled', new Error('IMAP is not enabled'), 'imap_disabled'],
    ['too many', new Error('Too many login attempts, try later'), 'too_many_attempts'],
    ['unknown', new Error('something odd'), 'unknown'],
    ['non-error value', 'plain string failure', 'unknown'],
    ['null', null, 'unknown'],
  ];

  it.each(cases)('%s', (_name, input, expected) => {
    expect(classifyError(input).category).toBe(expected);
  });

  it('returns MpwError instances unchanged', () => {
    const e = new MpwError('stale_id', 'stale');
    expect(classifyError(e)).toBe(e);
  });

  it('looks into the cause chain and keeps the original as cause', () => {
    const inner = withCode('ECONNREFUSED');
    const outer = new Error('wrapper', { cause: inner });
    const e = classifyError(outer);
    expect(e.category).toBe('connection_refused');
    expect(e.cause).toBe(outer);
  });

  it('never includes executedCommand (may carry a LOGIN password)', () => {
    const err = Object.assign(new Error('Command failed'), {
      authenticationFailed: true,
      executedCommand: 'a1 LOGIN user not-a-real-password',
    });
    const e = classifyError(err);
    expect(e.category).toBe('auth_failed');
    expect(e.message).not.toContain('not-a-real-password');
  });
});

describe('i18n hints for every error category', () => {
  it.each(ERROR_CATEGORIES.map((c) => [c]))('error.%s exists in en and cs', (category) => {
    expect(MESSAGES.en[`error.${category}`]).toBeTruthy();
    expect(MESSAGES.cs[`error.${category}`]).toBeTruthy();
    expect(t(`error.${category}`, 'cs')).not.toBe(t(`error.${category}`, 'en'));
  });
});
