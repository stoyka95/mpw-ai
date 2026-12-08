/**
 * SMTP side: RFC 822 building (nodemailer MailComposer, text only) and a sender that transmits
 * EXACTLY the bytes that were built/approved (`raw` + explicit `envelope`).
 *
 * Verified against nodemailer 10.6.4:
 * - `nodemailer/lib/mail-composer` is an `exports` entry (`./lib/mail-composer/index.js` also resolves
 *   through the `./lib/*.js` wildcard); the package ships its own typings, default export = class.
 * - CR/LF inside header values are folded into spaces by MimeNode (no header injection), see tests.
 * - With `raw` set, nodemailer sends the bytes untouched but reports a NEW random `info.messageId`
 *   that does not match the Message-ID header inside `raw`, so we read the id from the raw headers.
 */
import net from 'node:net';
import { createTransport } from 'nodemailer';
import type { SMTPTransportOptions } from 'nodemailer';
import addressparser from 'nodemailer/lib/addressparser';
import MailComposer from 'nodemailer/lib/mail-composer';
import { MpwError, classifyError } from '../errors.js';
import type { Endpoint } from '../config/schema.js';

export interface OutgoingMessage {
  from: string;
  to: string[];
  cc: string[];
  subject: string;
  text: string;
  inReplyTo?: string;
  references?: string[];
}

export interface SmtpSender {
  verify(): Promise<void>;
  send(
    msg: OutgoingMessage,
    raw: Buffer,
  ): Promise<{ messageId: string; accepted: string[]; rejected: string[] }>;
  close(): void;
}

const MESSAGE_ID_RE = /^<[\x21-\x3b\x3d\x3f-\x7e]{1,250}@[\x21-\x3b\x3d\x3f-\x7e]{1,250}>$/;

/**
 * Normalises a Message-ID to `<local@domain>` form (brackets are added when missing).
 * Returns undefined for anything that is not exactly one message-id (CR/LF, spaces, control chars, extra headers, ...).
 */
export function normalizeMessageId(value: string): string | undefined {
  const trimmed = value.trim();
  const bracketed = trimmed.startsWith('<') ? trimmed : `<${trimmed}>`;
  return MESSAGE_ID_RE.test(bracketed) ? bracketed : undefined;
}

/** Builds the exact RFC 822 bytes (text/plain, UTF-8). No attachments, no HTML. */
export async function buildRfc822(
  msg: OutgoingMessage,
  opts?: { messageId?: string; date?: Date; extraHeaders?: Record<string, string> },
): Promise<Buffer> {
  const mail: ConstructorParameters<typeof MailComposer>[0] = {
    from: msg.from,
    to: msg.to,
    cc: msg.cc,
    subject: msg.subject,
    text: msg.text,
    disableFileAccess: true,
    disableUrlAccess: true,
  };
  // Defense in depth: values that are not a single message-id are dropped, never written as headers.
  const inReplyTo = msg.inReplyTo ? normalizeMessageId(msg.inReplyTo) : undefined;
  if (inReplyTo) mail.inReplyTo = inReplyTo;
  const references = (msg.references ?? [])
    .map((r) => normalizeMessageId(r))
    .filter((r): r is string => r !== undefined);
  if (references.length > 0) mail.references = references;
  const customMessageId = opts?.messageId ? normalizeMessageId(opts.messageId) : undefined;
  if (customMessageId) mail.messageId = customMessageId;
  if (opts?.date) mail.date = opts.date;
  if (opts?.extraHeaders && Object.keys(opts.extraHeaders).length > 0)
    mail.headers = { ...opts.extraHeaders };
  return new MailComposer(mail).compile().build();
}

// ---- sender ---------------------------------------------------------------------------------

/** The subset of a nodemailer transporter we use (injectable in tests). */
export interface SmtpTransportLike {
  verify(): Promise<unknown>;
  sendMail(options: {
    envelope: { from: string; to: string[] };
    raw: Buffer;
  }): Promise<{ messageId?: string; accepted?: unknown[]; rejected?: unknown[] }>;
  close(): void;
}

export type SmtpTransportFactory = (options: SMTPTransportOptions) => SmtpTransportLike;

export interface SmtpSenderOptions {
  endpoint: Endpoint;
  username: string;
  getPassword: () => Promise<string>;
  insecureTls: boolean;
  /** Test seam; defaults to nodemailer's createTransport. */
  transportFactory?: SmtpTransportFactory;
}

const defaultFactory: SmtpTransportFactory = (options) => createTransport(options);

/** The bare address of a single `Name <a@b>` / `a@b` string, used for the SMTP envelope. */
export function envelopeAddress(value: string): string {
  const parsed = addressparser(value);
  if (parsed.length !== 1) {
    throw new MpwError('config', 'Not a valid e-mail address.');
  }
  const entry = parsed[0];
  if (
    entry &&
    'address' in entry &&
    typeof entry.address === 'string' &&
    entry.address.includes('@') &&
    !/[\s\r\n]/.test(entry.address)
  ) {
    return entry.address;
  }
  throw new MpwError('config', 'Not a valid e-mail address.');
}

function readMessageId(raw: Buffer): string | undefined {
  const crlf = raw.indexOf('\r\n\r\n');
  const lf = raw.indexOf('\n\n');
  const headerEnd =
    crlf !== -1 && (lf === -1 || crlf < lf) ? crlf : lf !== -1 ? lf : Math.min(raw.length, 16384);
  const head = raw.subarray(0, headerEnd).toString('latin1');
  const m = /^message-id:(?:[ \t]|\r?\n[ \t]+)*(<[^>\r\n]+>)/im.exec(head);
  return m?.[1];
}

function addressStrings(list: unknown[] | undefined): string[] {
  if (!list) return [];
  return list.map((x) => {
    if (typeof x === 'string') return x;
    if (x && typeof x === 'object' && 'address' in x && typeof x.address === 'string') return x.address;
    return String(x);
  });
}

export function createSmtpSender(opts: SmtpSenderOptions): SmtpSender {
  const factory = opts.transportFactory ?? defaultFactory;
  const open = new Set<SmtpTransportLike>();

  async function withTransport<T>(fn: (t: SmtpTransportLike) => Promise<T>): Promise<T> {
    const pass = await opts.getPassword();
    const { host, port, security } = opts.endpoint;
    const sni = net.isIP(host) === 0 ? { servername: host } : {};
    const options: SMTPTransportOptions = {
      host,
      port,
      // 465 / implicit TLS: secure. STARTTLS: start in plaintext but REQUIRE the upgrade (never login
      // or send over an unencrypted connection).
      secure: security === 'tls',
      requireTLS: security === 'starttls',
      ...sni,
      auth: { user: opts.username, pass },
      tls: { rejectUnauthorized: !opts.insecureTls, ...sni },
      logger: false,
      connectionTimeout: 20_000,
      greetingTimeout: 20_000,
      socketTimeout: 60_000,
    };
    const transport = factory(options);
    open.add(transport);
    try {
      return await fn(transport);
    } catch (err) {
      throw classifyError(err);
    } finally {
      open.delete(transport);
      transport.close();
    }
  }

  return {
    async verify() {
      await withTransport((t) => t.verify());
    },
    async send(msg, raw) {
      const envelope = {
        from: envelopeAddress(msg.from),
        to: [...msg.to, ...msg.cc].map(envelopeAddress),
      };
      if (envelope.to.length === 0) throw new MpwError('config', 'A message needs at least one recipient.');
      const info = await withTransport((t) => t.sendMail({ envelope, raw }));
      return {
        messageId: readMessageId(raw) ?? info.messageId ?? '',
        accepted: addressStrings(info.accepted),
        rejected: addressStrings(info.rejected),
      };
    },
    close() {
      for (const t of open) t.close();
      open.clear();
    },
  };
}
