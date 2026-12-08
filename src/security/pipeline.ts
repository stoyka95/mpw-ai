import { simpleParser } from 'mailparser';
import type { Address, RawMessage } from '../backend/types.js';
import { MpwError } from '../errors.js';
import { assessMessage, type Assessment } from './assess.js';
import { fenceUntrusted } from './fence.js';
import { findInjectionSignals } from './injection-patterns.js';
import { htmlToSafeText, plainToSafeText, stripInvisible, type SanitizeResult } from './sanitize.js';

export interface RenderedMessage {
  headers: {
    messageId?: string;
    from: string;
    to: string[];
    cc: string[];
    replyTo: string[];
    subject: string;
    date?: string;
    inReplyTo?: string;
  };
  assessment: Assessment;
  attachments: { attachmentId: string; filename: string; contentType: string; size: number }[];
  /** Already fenced. */
  body: string;
  truncated: boolean;
}

export const MAX_ATTACHMENT_BYTES = 256 * 1024;
const MAX_SUBJECT_CHARS = 300;
const MAX_NAME_CHARS = 100;
const MAX_FILENAME_CHARS = 200;
const MAX_LISTED_ADDRESSES = 50;
const MAX_LISTED_ATTACHMENTS = 100;

const PARSER_OPTIONS = {
  skipHtmlToText: true,
  skipImageLinks: true,
  skipTextToHtml: true,
  skipTextLinks: true,
  checksumAlgo: false,
} as const;

// ---------------------------------------------------------------------------------------------
// Header helpers. Header text is attacker controlled and lives outside the fence, so it is stripped of
// invisible characters, flattened to one line and length-limited.
// ---------------------------------------------------------------------------------------------

interface Cleaned {
  text: string;
  removed: number;
}

/**
 * Cleans one untrusted header-like string (search result subject/from, file names, folder names) for the model:
 * invisible characters removed, flattened to one line, length-capped (with an ellipsis) and checked for
 * injection phrases. `invisibleRemoved` counts the dropped code points.
 */
export function sanitizeHeaderText(
  s: string,
  maxLen = 300,
): { text: string; invisibleRemoved: number; signals: string[] } {
  // Bound the work first: nothing beyond a generous multiple of the cap can survive anyway.
  const bounded = s.length > maxLen * 8 + 64 ? s.slice(0, maxLen * 8 + 64) : s;
  const cleaned = cleanHeaderText(bounded, maxLen);
  return {
    text: cleaned.text,
    invisibleRemoved: cleaned.removed,
    signals: findInjectionSignals(cleaned.text),
  };
}

function cleanHeaderText(value: string | undefined, max: number): Cleaned {
  const stripped = stripInvisible(value ?? '');
  const oneLine = stripped.text.replace(/\s+/g, ' ').trim();
  return {
    text: oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine,
    removed: stripped.removed,
  };
}

interface AddressLike {
  name: string;
  address?: string;
  group?: AddressLike[];
}

function flattenAddresses(
  objs: { value: AddressLike[] } | { value: AddressLike[] }[] | undefined,
): Address[] {
  if (!objs) return [];
  const list = Array.isArray(objs) ? objs : [objs];
  const out: Address[] = [];
  const visit = (entries: AddressLike[]): void => {
    for (const e of entries) {
      if (e.group) visit(e.group);
      else if (e.address) out.push(e.name ? { name: e.name, address: e.address } : { address: e.address });
    }
  };
  for (const o of list) visit(o.value);
  return out;
}

function formatAddress(a: Address, counter: { removed: number }): string {
  const addr = cleanHeaderText(a.address, 254);
  counter.removed += addr.removed;
  const safeAddr = addr.text.replace(/[<>\s]/g, '');
  const name = cleanHeaderText(a.name, MAX_NAME_CHARS);
  counter.removed += name.removed;
  const safeName = name.text.replace(/[<>"]/g, '');
  return safeName ? `${safeName} <${safeAddr}>` : safeAddr;
}

function formatList(addresses: Address[], counter: { removed: number }): string[] {
  return addresses.slice(0, MAX_LISTED_ADDRESSES).map((a) => formatAddress(a, counter));
}

function authResultHeaders(headerLines: ReadonlyArray<{ key: string; line: string }>): string[] {
  return headerLines
    .filter((h) => h.key.toLowerCase() === 'authentication-results')
    .map((h) =>
      h.line
        .replace(/^[^:]*:/, '')
        .replace(/\r?\n[ \t]+/g, ' ')
        .trim(),
    );
}

function truncateText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  let cut = text.slice(0, maxChars);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1); // do not split a surrogate pair
  return { text: cut, truncated: true };
}

// ---------------------------------------------------------------------------------------------

export async function renderMessageForModel(
  raw: RawMessage,
  opts: {
    maxChars: number;
    /**
     * authserv-ids of the receiving mail system (e.g. the registrable domain of the IMAP host). Only an
     * Authentication-Results header from one of them is believed; default [] -> spf/dkim/dmarc 'unknown'.
     */
    trustedAuthservIds?: string[];
  },
): Promise<RenderedMessage> {
  const parsed = await simpleParser(raw.source, PARSER_OPTIONS);

  const from = flattenAddresses(parsed.from);
  const to = flattenAddresses(parsed.to);
  const cc = flattenAddresses(parsed.cc);
  const replyTo = flattenAddresses(parsed.replyTo);

  const headerRemoved = { removed: 0 };
  const subject = cleanHeaderText(parsed.subject, MAX_SUBJECT_CHARS);
  headerRemoved.removed += subject.removed;
  const messageId = cleanHeaderText(parsed.messageId, 300);
  const inReplyTo = cleanHeaderText(parsed.inReplyTo, 300);
  const fromText = formatList(from, headerRemoved)[0] ?? '';
  const toText = formatList(to, headerRemoved);
  const ccText = formatList(cc, headerRemoved);
  const replyToText = formatList(replyTo, headerRemoved);

  let sanitized: SanitizeResult;
  const html = typeof parsed.html === 'string' && parsed.html.trim() !== '' ? parsed.html : null;
  if (html !== null) {
    sanitized = htmlToSafeText(html);
    if (sanitized.text === '' && parsed.text) {
      const fallback = plainToSafeText(parsed.text);
      sanitized = {
        ...fallback,
        hiddenBlocksRemoved: sanitized.hiddenBlocksRemoved + fallback.hiddenBlocksRemoved,
        invisibleCharsRemoved: sanitized.invisibleCharsRemoved + fallback.invisibleCharsRemoved,
        commentsRemoved: sanitized.commentsRemoved + fallback.commentsRemoved,
        imagesRemoved: sanitized.imagesRemoved + fallback.imagesRemoved,
        ...(sanitized.inputTruncated ? { inputTruncated: true } : {}),
        ...(sanitized.simplifiedRender ? { simplifiedRender: true } : {}),
      };
    }
  } else {
    sanitized = plainToSafeText(parsed.text ?? '');
  }

  const attachments = parsed.attachments.slice(0, MAX_LISTED_ATTACHMENTS).map((att, index) => ({
    attachmentId: `a${index}`,
    filename: cleanHeaderText(att.filename, MAX_FILENAME_CHARS).text || `attachment-${index}`,
    contentType: cleanHeaderText(att.contentType, 100).text.toLowerCase() || 'application/octet-stream',
    size: att.size,
  }));

  const extraUntrustedText = [
    fromText,
    ...toText,
    ...ccText,
    ...replyToText,
    ...attachments.map((a) => a.filename),
  ].filter(Boolean);

  const assessment = assessMessage({
    from,
    replyTo,
    authResults: authResultHeaders(parsed.headerLines),
    sanitize: {
      ...sanitized,
      invisibleCharsRemoved: sanitized.invisibleCharsRemoved + headerRemoved.removed,
    },
    bodyText: sanitized.text,
    subject: subject.text,
    extraUntrustedText,
    trustedAuthservIds: opts.trustedAuthservIds ?? [],
  });

  const cut = truncateText(sanitized.text, opts.maxChars);

  const date = parsed.date && !Number.isNaN(parsed.date.getTime()) ? parsed.date.toISOString() : undefined;
  const headers: RenderedMessage['headers'] = {
    from: fromText,
    to: toText,
    cc: ccText,
    replyTo: replyToText,
    subject: subject.text,
  };
  if (messageId.text) headers.messageId = messageId.text;
  if (date) headers.date = date;
  if (inReplyTo.text) headers.inReplyTo = inReplyTo.text;

  return {
    headers,
    assessment,
    attachments,
    body: fenceUntrusted(cut.text),
    truncated: cut.truncated || raw.truncated || sanitized.inputTruncated === true,
  };
}

// ---------------------------------------------------------------------------------------------

function isTextual(contentType: string): boolean {
  const ct = contentType.toLowerCase().split(';')[0]?.trim() ?? '';
  return ct.startsWith('text/') || ct === 'application/json' || ct === 'application/csv';
}

function decode(buf: Buffer, charset: string | undefined): string {
  try {
    return new TextDecoder(charset ?? 'utf-8').decode(buf);
  } catch {
    return new TextDecoder('utf-8').decode(buf);
  }
}

export const DEFAULT_ATTACHMENT_MAX_CHARS = 20000;

export async function renderAttachmentForModel(
  raw: RawMessage,
  attachmentId: string,
  opts: { maxChars?: number } = {},
): Promise<{
  filename: string;
  contentType: string;
  body: string;
  truncated: boolean;
  /** Injection phrases found in the (sanitised) attachment text. */
  signals: string[];
}> {
  const m = /^a(\d{1,4})$/.exec(attachmentId);
  if (!m?.[1]) throw new MpwError('invalid_id', 'Invalid attachment id.');
  const index = Number(m[1]);
  const maxChars = Math.max(0, Math.floor(opts.maxChars ?? DEFAULT_ATTACHMENT_MAX_CHARS));

  const parsed = await simpleParser(raw.source, PARSER_OPTIONS);
  const att = parsed.attachments[index];
  if (!att) throw new MpwError('not_found', 'Attachment not found in this message.');

  const contentType = (att.contentType || 'application/octet-stream').toLowerCase();
  const filename = cleanHeaderText(att.filename, MAX_FILENAME_CHARS).text || `attachment-${index}`;
  if (!isTextual(contentType)) {
    throw new MpwError(
      'unsupported',
      `Attachments of type ${cleanHeaderText(contentType, 100).text} cannot be read.`,
      {
        hint: 'Only text/*, application/json and CSV attachments are supported.',
      },
    );
  }

  const tooBig = att.content.length > MAX_ATTACHMENT_BYTES;
  const bytes = tooBig ? att.content.subarray(0, MAX_ATTACHMENT_BYTES) : att.content;
  const ctHeader = att.headers.get('content-type');
  const params =
    ctHeader && typeof ctHeader === 'object' && 'params' in ctHeader
      ? (ctHeader.params as Record<string, string | undefined>)
      : undefined;
  const charset = params?.['charset'];
  const decoded = decode(bytes, charset);

  const isHtml = contentType.split(';')[0]?.trim() === 'text/html';
  const sanitized = isHtml ? htmlToSafeText(decoded) : plainToSafeText(decoded);
  const cut = truncateText(sanitized.text, maxChars);

  return {
    filename,
    contentType: cleanHeaderText(contentType, 100).text,
    body: fenceUntrusted(cut.text, { label: 'attachment' }),
    truncated: tooBig || raw.truncated || cut.truncated || sanitized.inputTruncated === true,
    signals: findInjectionSignals(`${filename}\n${cut.text}`),
  };
}
