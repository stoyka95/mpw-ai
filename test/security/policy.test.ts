import { describe, expect, it } from 'vitest';
import type { AccountConfig, Limits } from '../../src/config/schema.js';
import { MpwError } from '../../src/errors.js';
import {
  RateLimiter,
  TokenBucket,
  assertFolderAllowed,
  checkRecipients,
  hasPermission,
  isFolderAllowed,
} from '../../src/security/policy.js';

function account(over: Partial<AccountConfig> = {}): AccountConfig {
  return {
    email: 'user@example.test',
    auth: { passwordEnv: 'X' },
    permissions: ['read'],
    folders: { allow: ['*'], deny: [] },
    insecureTls: false,
    ...over,
  };
}

const limits: Limits = {
  searchMax: 50,
  bodyMaxChars: 20000,
  sendPerHour: 10,
  maxRecipients: 3,
  toolCallsPerMinute: 60,
};

function code(fn: () => void): string | undefined {
  try {
    fn();
  } catch (e) {
    return e instanceof MpwError ? e.category : `other:${String(e)}`;
  }
  return undefined;
}

describe('hasPermission', () => {
  it('always grants read and checks the rest against the account', () => {
    const a = account({ permissions: ['read', 'draft'] });
    expect(hasPermission(a, 'read')).toBe(true);
    expect(hasPermission(a, 'draft')).toBe(true);
    for (const p of ['organize', 'trash', 'send'] as const) expect(hasPermission(a, p)).toBe(false);
    expect(hasPermission(account({ permissions: [] }), 'read')).toBe(true);
  });
});

describe('isFolderAllowed', () => {
  it('allows everything with the default allow-list', () => {
    expect(isFolderAllowed(account(), 'INBOX')).toBe(true);
    expect(isFolderAllowed(account(), 'Archive/2024')).toBe(true);
  });

  it('matches globs case-insensitively against the full path and the last segment', () => {
    const a = account({ folders: { allow: ['INBOX', 'Projects*', 'Sent'], deny: [] } });
    expect(isFolderAllowed(a, 'inbox')).toBe(true);
    expect(isFolderAllowed(a, 'projects/Alpha')).toBe(true);
    expect(isFolderAllowed(a, 'INBOX.Sent')).toBe(true); // last segment "Sent"
    expect(isFolderAllowed(a, 'Work/Sent')).toBe(true);
    expect(isFolderAllowed(a, 'Private')).toBe(false);
    expect(isFolderAllowed(a, 'Private/Other')).toBe(false);
  });

  it('deny wins over allow, covers sub-folders and works on the last segment', () => {
    const a = account({ folders: { allow: ['*'], deny: ['Secret*', 'Trash', 'INBOX/Finance'] } });
    expect(isFolderAllowed(a, 'Secret')).toBe(false);
    expect(isFolderAllowed(a, 'SecretStuff/Sub')).toBe(false);
    expect(isFolderAllowed(a, 'Secret/Deep/Deeper')).toBe(false);
    expect(isFolderAllowed(a, 'Archive/Trash')).toBe(false);
    expect(isFolderAllowed(a, 'INBOX/Finance')).toBe(false);
    expect(isFolderAllowed(a, 'INBOX/Finance/2024')).toBe(false);
    expect(isFolderAllowed(a, 'INBOX/Other')).toBe(true);
    expect(isFolderAllowed(a, 'Public')).toBe(true);
  });

  it('allows INBOX unless explicitly denied, even with a restrictive allow-list', () => {
    expect(isFolderAllowed(account({ folders: { allow: ['Sent'], deny: [] } }), 'INBOX')).toBe(true);
    expect(isFolderAllowed(account({ folders: { allow: ['*'], deny: ['inbox'] } }), 'INBOX')).toBe(false);
    expect(isFolderAllowed(account({ folders: { allow: [], deny: [] } }), 'Sent')).toBe(false);
  });

  it('treats regex characters in patterns literally and rejects empty/odd paths', () => {
    const a = account({ folders: { allow: ['a.b(1)+'], deny: [] } });
    expect(isFolderAllowed(a, 'a.b(1)+')).toBe(true);
    expect(isFolderAllowed(a, 'aXb(1)+')).toBe(false);
    expect(isFolderAllowed(account(), '')).toBe(false);
    expect(isFolderAllowed(account(), 'INBOX\r\nX')).toBe(false);
  });

  it('assertFolderAllowed throws folder_denied', () => {
    const a = account({ folders: { allow: ['*'], deny: ['Secret'] } });
    expect(code(() => assertFolderAllowed(a, 'Secret'))).toBe('folder_denied');
    expect(code(() => assertFolderAllowed(a, 'INBOX'))).toBeUndefined();
  });
});

describe('TokenBucket', () => {
  it('starts full, drains and refills with a fake clock', () => {
    let now = 1000;
    const b = new TokenBucket(3, 1 / 1000, () => now);
    expect(b.tryTake()).toBe(true);
    expect(b.tryTake()).toBe(true);
    expect(b.tryTake()).toBe(true);
    expect(b.tryTake()).toBe(false);
    now += 999;
    expect(b.tryTake()).toBe(false);
    now += 1;
    expect(b.tryTake()).toBe(true);
    expect(b.tryTake()).toBe(false);
    now += 60_000; // capped at capacity
    expect(b.tryTake(3)).toBe(true);
    expect(b.tryTake()).toBe(false);
  });

  it('refuses amounts above capacity and survives a clock that goes backwards', () => {
    let now = 5000;
    const b = new TokenBucket(2, 0.001, () => now);
    expect(b.tryTake(3)).toBe(false);
    expect(b.tryTake(2)).toBe(true);
    now = 1000;
    expect(b.tryTake()).toBe(false);
    now = 6000;
    expect(b.tryTake()).toBe(true);
  });
});

describe('RateLimiter', () => {
  it('allows perMinute calls per key, then throws rate_limited, then recovers', () => {
    let now = 0;
    const rl = new RateLimiter(3, () => now);
    for (let i = 0; i < 3; i++) rl.check('acc');
    expect(code(() => rl.check('acc'))).toBe('rate_limited');
    rl.check('other'); // keys are independent
    now += 20_000; // 1 token per 20 s at 3/min
    expect(code(() => rl.check('acc'))).toBeUndefined();
    expect(code(() => rl.check('acc'))).toBe('rate_limited');
    now += 120_000;
    for (let i = 0; i < 3; i++) rl.check('acc');
    expect(code(() => rl.check('acc'))).toBe('rate_limited');
  });
});

describe('checkRecipients', () => {
  it('accepts plain addresses within the limit', () => {
    expect(
      code(() => checkRecipients(['a@example.test', 'b.c+tag@sub.example.test'], ['d@example.test'], limits)),
    ).toBeUndefined();
  });

  it('enforces to+cc <= maxRecipients and at least one recipient', () => {
    expect(code(() => checkRecipients(['a@x.test', 'b@x.test'], ['c@x.test', 'd@x.test'], limits))).toBe(
      'limit_exceeded',
    );
    expect(code(() => checkRecipients(['a@x.test', 'b@x.test', 'c@x.test'], [], limits))).toBeUndefined();
    expect(code(() => checkRecipients([], [], limits))).toBe('limit_exceeded');
  });

  it.each([
    'a@example.test\r\nBcc: evil@example.test',
    'a@example.test\nBcc: evil@example.test',
    'evil@example.test\r',
    '\na@example.test',
    'a@example.test, b@example.test',
    'Name <a@example.test>',
    '"a b"@example.test',
    'a@example',
    'a@@example.test',
    '@example.test',
    'a@-example.test',
    'a@example..test',
    '.a@example.test',
    'a..b@example.test',
    'a b@example.test',
    'a@exämple.test',
    'a@[127.0.0.1]',
    '',
  ])('rejects invalid address %j', (addr) => {
    expect(code(() => checkRecipients([addr], [], limits))).toBe('permission_denied');
    expect(code(() => checkRecipients(['ok@example.test'], [addr], limits))).toBe('permission_denied');
  });

  it('rejects overlong addresses', () => {
    expect(code(() => checkRecipients([`${'a'.repeat(65)}@example.test`], [], limits))).toBe(
      'permission_denied',
    );
  });

  it('applies allowedRecipientDomains case-insensitively with exact domain match', () => {
    const allowed = ['Example.TEST', '@partner.test'];
    expect(
      code(() => checkRecipients(['a@EXAMPLE.test', 'b@partner.test'], [], limits, allowed)),
    ).toBeUndefined();
    expect(code(() => checkRecipients(['a@evil.test'], [], limits, allowed))).toBe('permission_denied');
    expect(code(() => checkRecipients(['a@example.test'], ['b@sub.example.test'], limits, allowed))).toBe(
      'permission_denied',
    );
    expect(code(() => checkRecipients(['a@example.test.evil.test'], [], limits, allowed))).toBe(
      'permission_denied',
    );
  });

  it('treats an empty allow-list as "no domain allowed" and undefined as "no restriction"', () => {
    expect(code(() => checkRecipients(['a@example.test'], [], limits, []))).toBe('permission_denied');
    expect(code(() => checkRecipients(['a@example.test'], [], limits, undefined))).toBeUndefined();
  });
});

describe('isFolderAllowed - deny matches at any depth (M1)', () => {
  const denySecret = account({ folders: { allow: ['*'], deny: ['Secret'] } });

  it.each([
    'Secret',
    'secret',
    'Secret/child',
    'INBOX/Secret',
    'INBOX.Secret',
    'INBOX/Secret/child',
    'INBOX.Secret.child',
    'A/Secret/b/c',
    'A.Secret.b.c',
    'A/b.Secret/c',
    'INBOX//Secret',
  ])('denies %s when "Secret" is denied', (path) => {
    expect(isFolderAllowed(denySecret, path)).toBe(false);
  });

  it('does not deny look-alike names', () => {
    for (const p of ['Secrets', 'NotSecret', 'INBOX/Secret2/child', 'INBOX', 'Archive/2024']) {
      expect(isFolderAllowed(denySecret, p)).toBe(true);
    }
  });

  it('matches multi-segment deny entries in either delimiter, anywhere in the path', () => {
    const a = account({ folders: { allow: ['*'], deny: ['Work/Private'] } });
    for (const p of [
      'Work/Private',
      'Work.Private',
      'Work/Private/x',
      'INBOX/Work/Private',
      'X.Work.Private.Y',
    ]) {
      expect(isFolderAllowed(a, p)).toBe(false);
    }
    expect(isFolderAllowed(a, 'Work')).toBe(true);
    expect(isFolderAllowed(a, 'Private')).toBe(true);
    const dotted = account({ folders: { allow: ['*'], deny: ['INBOX.Secret'] } });
    expect(isFolderAllowed(dotted, 'INBOX/Secret/child')).toBe(false);
  });

  it('supports * globs against any segment', () => {
    const a = account({ folders: { allow: ['*'], deny: ['*Trash*', 'Private*'] } });
    for (const p of ['INBOX/Private', 'INBOX/Private/sub', 'Private/sub', 'A/My Trash/x', 'Deleted.Trash']) {
      expect(isFolderAllowed(a, p)).toBe(false);
    }
    expect(isFolderAllowed(a, 'INBOX/Work')).toBe(true);
  });

  it('is case-insensitive and NFC-normalised (Czech names, composed vs decomposed)', () => {
    const nfc = 'Koš'.normalize('NFC');
    const nfd = 'Koš'.normalize('NFD');
    expect(nfd).not.toBe(nfc);
    for (const deny of [nfc, nfd]) {
      const a = account({ folders: { allow: ['*'], deny: [deny] } });
      for (const path of [nfc, nfd, `INBOX/${nfd}`, `INBOX.${nfc}.dítě`, `A/${nfd.toUpperCase()}/b`]) {
        expect(isFolderAllowed(a, path)).toBe(false);
      }
      expect(isFolderAllowed(a, 'Kos')).toBe(true);
    }
  });

  it('keeps the documented allow semantics (full path or last segment only)', () => {
    const a = account({ folders: { allow: ['Work'], deny: [] } });
    expect(isFolderAllowed(a, 'Work')).toBe(true);
    expect(isFolderAllowed(a, 'Projects/Work')).toBe(true);
    expect(isFolderAllowed(a, 'Work/Sub')).toBe(false);
    expect(isFolderAllowed(a, 'INBOX')).toBe(true);
    const b = account({ folders: { allow: ['Ž*'], deny: [] } });
    expect(isFolderAllowed(b, 'ž'.normalize('NFD') + 'ába')).toBe(true);
  });

  it('refuses absurdly deep paths instead of doing quadratic work', () => {
    const deep = Array.from({ length: 100 }, () => 'a').join('/');
    expect(isFolderAllowed(denySecret, deep)).toBe(false);
  });
});
