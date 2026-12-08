import { MpwError } from './errors.js';

export interface MessageRef {
  account: string;
  folder: string;
  uidValidity: number;
  uid: number;
}

const ID_PREFIX = 'm1.';
const BASE64URL = /^[A-Za-z0-9_-]*$/;

function isNonNegativeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

function isPositiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;
}

function toBase64Url(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

function fromBase64Url(payload: string): unknown {
  if (!BASE64URL.test(payload)) throw new Error('bad alphabet');
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
}

export function encodeMessageId(ref: MessageRef): string {
  return ID_PREFIX + toBase64Url([ref.account, ref.folder, ref.uidValidity, ref.uid]);
}

export function decodeMessageId(id: string): MessageRef {
  const invalid = (cause?: unknown): MpwError =>
    new MpwError('invalid_id', 'Invalid message id.', {
      hint: 'Use an id returned by search_messages.',
      cause,
    });
  if (typeof id !== 'string' || !id.startsWith(ID_PREFIX)) throw invalid();
  try {
    const parsed = fromBase64Url(id.slice(ID_PREFIX.length));
    if (!Array.isArray(parsed) || parsed.length !== 4) throw invalid();
    const [account, folder, uidValidity, uid] = parsed as unknown[];
    if (
      typeof account !== 'string' ||
      typeof folder !== 'string' ||
      !isNonNegativeInt(uidValidity) ||
      !isPositiveInt(uid)
    ) {
      throw invalid();
    }
    return { account, folder, uidValidity, uid };
  } catch (err) {
    throw err instanceof MpwError ? err : invalid(err);
  }
}

export interface Cursor {
  folder: string;
  uidValidity: number;
  offset: number;
}

const CURSOR_PREFIX = 'c1.';

export function encodeCursor(c: Cursor): string {
  return CURSOR_PREFIX + toBase64Url([c.folder, c.uidValidity, c.offset]);
}

export function decodeCursor(s: string): Cursor {
  const invalid = (cause?: unknown): MpwError =>
    new MpwError('invalid_id', 'Invalid cursor.', {
      hint: 'Use the cursor returned by the previous call.',
      cause,
    });
  if (typeof s !== 'string' || !s.startsWith(CURSOR_PREFIX)) throw invalid();
  try {
    const parsed = fromBase64Url(s.slice(CURSOR_PREFIX.length));
    if (!Array.isArray(parsed) || parsed.length !== 3) throw invalid();
    const [folder, uidValidity, offset] = parsed as unknown[];
    if (typeof folder !== 'string' || !isNonNegativeInt(uidValidity) || !isNonNegativeInt(offset)) {
      throw invalid();
    }
    return { folder, uidValidity, offset };
  } catch (err) {
    throw err instanceof MpwError ? err : invalid(err);
  }
}
