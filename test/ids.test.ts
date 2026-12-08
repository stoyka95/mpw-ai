import { describe, expect, it } from 'vitest';
import { MpwError } from '../src/errors.js';
import { decodeCursor, decodeMessageId, encodeCursor, encodeMessageId } from '../src/ids.js';

describe('message ids', () => {
  it('round-trips, including non-ASCII folder names', () => {
    const ref = { account: 'work', folder: 'INBOX/Odeslané', uidValidity: 1700000000, uid: 42 };
    const id = encodeMessageId(ref);
    expect(id.startsWith('m1.')).toBe(true);
    expect(id).toMatch(/^m1\.[A-Za-z0-9_-]+$/);
    expect(decodeMessageId(id)).toEqual(ref);
  });

  it('uses the documented payload format', () => {
    const id = encodeMessageId({ account: 'a', folder: 'INBOX', uidValidity: 7, uid: 9 });
    const payload = Buffer.from(id.slice(3), 'base64url').toString('utf8');
    expect(JSON.parse(payload)).toEqual(['a', 'INBOX', 7, 9]);
  });

  it.each([
    '',
    'garbage',
    'm2.abc',
    'm1.',
    'm1.!!!',
    'm1.' + Buffer.from('not json').toString('base64url'),
    'm1.' + Buffer.from('{"a":1}').toString('base64url'),
    'm1.' + Buffer.from('["a","INBOX",1]').toString('base64url'),
    'm1.' + Buffer.from('["a","INBOX","1",2]').toString('base64url'),
    'm1.' + Buffer.from('["a","INBOX",1,-2]').toString('base64url'),
    'm1.' + Buffer.from('[1,"INBOX",1,2]').toString('base64url'),
  ])('rejects invalid id %j with invalid_id', (bad) => {
    try {
      decodeMessageId(bad);
      expect.unreachable('should throw');
    } catch (err) {
      expect(err).toBeInstanceOf(MpwError);
      expect((err as MpwError).category).toBe('invalid_id');
    }
  });

  it('rejects non-string input', () => {
    expect(() => decodeMessageId(undefined as unknown as string)).toThrow(MpwError);
  });
});

describe('cursors', () => {
  it('round-trips', () => {
    const c = { folder: 'INBOX', uidValidity: 5, offset: 40 };
    expect(decodeCursor(encodeCursor(c))).toEqual(c);
  });

  it('rejects invalid cursors', () => {
    for (const bad of ['', 'x', 'c1.', 'c1.@@', 'm1.' + Buffer.from('["a",1,2]').toString('base64url')]) {
      expect(() => decodeCursor(bad)).toThrow(MpwError);
    }
    expect(() => decodeCursor('c1.' + Buffer.from('["INBOX",1,-1]').toString('base64url'))).toThrow(MpwError);
  });
});
