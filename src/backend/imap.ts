/**
 * ImapBackend on imapflow 2.12.2.
 *
 * Verified in node_modules/imapflow (dist/esm, v2.12.2):
 * - Options: `secure`, `doSTARTTLS` (true = STARTTLS REQUIRED, connect fails otherwise; combining it with
 *   `secure: true` throws), `servername`, `tls` (node tls options, so `rejectUnauthorized`), `logger`
 *   (false disables), `disableAutoIdle`.
 * - `getMailboxLock(path, { readOnly: true })` selects with EXAMINE.
 * - `fetch`/`fetchOne` with `{ source: true | { start, maxLength } }` is sent as `BODY.PEEK[]<partial>`
 *   (commands/fetch.js `setBodyPeek`; `BINARY.PEEK` only when `binary: true`, which we never pass), so
 *   the \Seen flag is NOT set. Combined with the read-only lock this is doubly safe.
 * - `search(query, { uid: true })` resolves `false` when the server answers NO/BAD (e.g. BADCHARSET) and
 *   rethrows connection-level failures. Non-ASCII values are sent with `CHARSET UTF-8` automatically.
 * - `messageMove` WITHOUT the MOVE capability silently emulates COPY + \Deleted + EXPUNGE
 *   (commands/move.js). We refuse that path (see move()): this backend never expunges.
 * - A missing mailbox surfaces as an error with `mailboxMissing === true` (getMailboxLock / status).
 *
 * The narrow `ImapClientLike` interface deliberately omits messageDelete / mailboxDelete / expunge-ish
 * methods, so this class cannot call them.
 */
import net from 'node:net';
import { ImapFlow } from 'imapflow';
import type {
  FetchMessageObject,
  FetchQueryObject,
  ImapFlowOptions,
  ListResponse,
  MailboxObject,
  MessageEnvelopeObject,
  MessageStructureObject,
  SearchObject,
  StatusObject,
} from 'imapflow';
import { MpwError, classifyError } from '../errors.js';
import { log } from '../log.js';
import type { Endpoint } from '../config/schema.js';
import type {
  Address,
  EnvelopeSummary,
  FolderInfo,
  FolderStatus,
  MailBackend,
  RawMessage,
  SearchCriteria,
  SearchResult,
} from './types.js';

/** The part of ImapFlow this backend uses. No delete/expunge methods on purpose. */
export interface ImapClientLike {
  readonly usable: boolean;
  readonly capabilities: Map<string, boolean | number>;
  readonly mailbox: MailboxObject | false;
  connect(): Promise<void>;
  logout(): Promise<void>;
  close(): void;
  on(event: 'error' | 'close', listener: (...args: any[]) => void): unknown; // eslint-disable-line @typescript-eslint/no-explicit-any -- mirrors EventEmitter
  list(): Promise<ListResponse[]>;
  status(
    path: string,
    query: { messages?: boolean; unseen?: boolean; uidValidity?: boolean },
  ): Promise<StatusObject | false>;
  getMailboxLock(path: string, options?: { readOnly?: boolean }): Promise<{ path: string; release(): void }>;
  search(query: SearchObject, options?: { uid?: boolean }): Promise<number[] | false | undefined>;
  fetch(
    range: string,
    query: FetchQueryObject,
    options?: { uid?: boolean },
  ): AsyncIterable<FetchMessageObject>;
  fetchOne(
    seq: string,
    query: FetchQueryObject,
    options?: { uid?: boolean },
  ): Promise<FetchMessageObject | false>;
  messageFlagsAdd(range: string, flags: string[], options?: { uid?: boolean }): Promise<boolean>;
  messageFlagsRemove(range: string, flags: string[], options?: { uid?: boolean }): Promise<boolean>;
  messageMove(range: string, destination: string, options?: { uid?: boolean }): Promise<unknown>;
  append(
    path: string,
    content: string | Buffer,
    flags?: string[],
  ): Promise<{ uid?: number | undefined } | false>;
}

export type ImapClientFactory = (options: ImapFlowOptions) => ImapClientLike;

export interface ImapBackendOptions {
  accountId: string;
  endpoint: Endpoint;
  username: string;
  getPassword: () => Promise<string>;
  insecureTls: boolean;
  idleTimeoutMs?: number;
  /** Test seam; defaults to `new ImapFlow(options)`. */
  clientFactory?: ImapClientFactory;
  /** Connection attempts before giving up (default 3). */
  maxConnectAttempts?: number;
  /** First backoff delay; doubles per attempt (default 500 ms). */
  backoffBaseMs?: number;
  /** Test seam for the backoff wait. */
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_IDLE_MS = 60_000;
const FALLBACK_SCAN_LIMIT = 500;

/** Failures that must NOT be retried (a retry could lock the account or can never succeed). */
const NO_RETRY = new Set([
  'auth_failed',
  'imap_disabled',
  'app_password_required',
  'oauth_required',
  'too_many_attempts',
  'tls_certificate',
  'dns',
  'config',
]);

const defaultFactory: ImapClientFactory = (options) => new ImapFlow(options);

/** Routes only imapflow warnings/errors (message text only) to stderr; never debug traffic. */
const imapLogger = {
  debug: (): void => undefined,
  info: (): void => undefined,
  warn: (obj: unknown): void => log.warn(`imapflow: ${logText(obj)}`),
  error: (obj: unknown): void => log.error(`imapflow: ${logText(obj)}`),
};

function logText(obj: unknown): string {
  if (obj && typeof obj === 'object' && 'msg' in obj && typeof obj.msg === 'string') return obj.msg;
  return 'event';
}

function isAscii(s: string): boolean {
  // eslint-disable-next-line no-control-regex -- intentional: tests for any byte outside 7-bit ASCII
  return /^[\x00-\x7f]*$/.test(s);
}

/** "1,2,3,7,8" -> "1:3,7:8" */
export function toUidSet(uids: number[]): string {
  const sorted = [...new Set(uids)].sort((a, b) => a - b);
  const parts: string[] = [];
  let i = 0;
  while (i < sorted.length) {
    const start = sorted[i] as number;
    let end = start;
    while (i + 1 < sorted.length && (sorted[i + 1] as number) === end + 1) {
      i++;
      end = sorted[i] as number;
    }
    parts.push(end === start ? String(start) : `${start}:${end}`);
    i++;
  }
  return parts.join(',');
}

function toAddresses(list: MessageEnvelopeObject['from']): Address[] {
  const out: Address[] = [];
  for (const a of list ?? []) {
    if (!a.address) continue;
    out.push(a.name ? { name: a.name, address: a.address } : { address: a.address });
  }
  return out;
}

function structureHasAttachment(node: MessageStructureObject | undefined): boolean {
  if (!node) return false;
  const type = (node.type ?? '').toLowerCase();
  if (node.childNodes && node.childNodes.length > 0) return node.childNodes.some(structureHasAttachment);
  if (node.disposition?.toLowerCase() === 'attachment') return true;
  const filename = node.dispositionParameters?.['filename'] ?? node.parameters?.['name'];
  return Boolean(filename) && !type.startsWith('text/');
}

function envelopeText(env: MessageEnvelopeObject | undefined): {
  from: string;
  to: string;
  cc: string;
  subject: string;
} {
  const names = (l: MessageEnvelopeObject['from']): string =>
    (l ?? []).map((a) => `${a.name ?? ''} ${a.address ?? ''}`).join(' ');
  return { from: names(env?.from), to: names(env?.to), cc: names(env?.cc), subject: env?.subject ?? '' };
}

function includesCi(haystack: string, needle: string): boolean {
  return haystack.normalize('NFC').toLowerCase().includes(needle.normalize('NFC').toLowerCase());
}

function mapError(err: unknown): MpwError {
  if (err instanceof MpwError) return err;
  if (err && typeof err === 'object') {
    const e = err as { mailboxMissing?: unknown; code?: unknown };
    if (e.mailboxMissing === true || e.code === 'NotFound') {
      return new MpwError('not_found', 'Folder not found on the server.', { cause: err });
    }
  }
  return classifyError(err);
}

export class ImapBackend implements MailBackend {
  readonly accountId: string;

  private readonly opts: ImapBackendOptions;
  private readonly idleMs: number;
  private client: ImapClientLike | undefined;
  private connecting: Promise<ImapClientLike> | undefined;
  private inflight = 0;
  private idleTimer: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(opts: ImapBackendOptions) {
    this.opts = opts;
    this.accountId = opts.accountId;
    this.idleMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_MS;
  }

  // ---- MailBackend ----------------------------------------------------------------------------

  capabilities(): Promise<string[]> {
    return this.run(async (c) => [...c.capabilities.keys()]);
  }

  listFolders(): Promise<FolderInfo[]> {
    return this.run(async (c) => {
      const list = await c.list();
      return list.map((f): FolderInfo => {
        const info: FolderInfo = {
          path: f.path,
          name: f.name,
          delimiter: f.delimiter,
          flags: [...f.flags],
          subscribed: f.subscribed,
        };
        if (f.specialUse) info.specialUse = f.specialUse;
        return info;
      });
    });
  }

  folderStatus(path: string): Promise<FolderStatus> {
    return this.run(async (c) => {
      const s = await c.status(path, { messages: true, unseen: true, uidValidity: true });
      if (!s) throw new MpwError('not_found', `Folder not found: ${path}`);
      return {
        path,
        messages: s.messages ?? 0,
        unseen: s.unseen ?? 0,
        uidValidity: Number(s.uidValidity ?? 0n),
      };
    });
  }

  search(path: string, criteria: SearchCriteria): Promise<SearchResult> {
    return this.run((c) =>
      this.withLock(c, path, true, async (uidValidity) => {
        const nonAscii = this.nonAsciiFields(criteria);
        let uids: number[] | false | undefined;
        try {
          uids = await c.search(this.toQuery(criteria), { uid: true });
        } catch (err) {
          if (nonAscii.length === 0 || !isServerRefusal(err)) throw err;
          uids = false;
        }
        if (Array.isArray(uids)) {
          return { uidValidity, uids: [...new Set(uids)].sort((a, b) => b - a), clientSideFilter: false };
        }
        if (nonAscii.length === 0) {
          throw new MpwError('unknown', 'The server rejected the search request.');
        }
        return this.clientSideSearch(c, uidValidity, criteria, nonAscii);
      }),
    );
  }

  fetchEnvelopes(path: string, uids: number[]): Promise<EnvelopeSummary[]> {
    if (uids.length === 0) return Promise.resolve([]);
    return this.run((c) =>
      this.withLock(c, path, true, async (uidValidity) => {
        const order = new Map(uids.map((u, i) => [u, i]));
        const out: EnvelopeSummary[] = [];
        const query = { uid: true, envelope: true, flags: true, size: true, bodyStructure: true };
        for await (const msg of c.fetch(toUidSet(uids), query, { uid: true })) {
          if (!order.has(msg.uid)) continue;
          out.push(this.toEnvelope(msg, path, uidValidity));
        }
        return out.sort((a, b) => (order.get(a.uid) ?? 0) - (order.get(b.uid) ?? 0));
      }),
    );
  }

  fetchSource(path: string, uid: number, maxBytes: number): Promise<RawMessage> {
    return this.run((c) =>
      this.withLock(c, path, true, async (uidValidity) => {
        const limit = Math.max(0, Math.floor(maxBytes));
        // imapflow treats maxLength 0 as "no limit", so a zero cap only asks for the size.
        const query: FetchQueryObject =
          limit > 0
            ? { uid: true, size: true, source: { start: 0, maxLength: limit } }
            : { uid: true, size: true };
        const msg = await c.fetchOne(String(uid), query, { uid: true });
        if (!msg) throw new MpwError('not_found', `No message with UID ${uid} in ${path}`);
        const body = msg.source ?? Buffer.alloc(0);
        const source = body.length > limit ? body.subarray(0, limit) : body;
        const size = msg.size ?? source.length;
        return { uidValidity, source, truncated: size > source.length, size };
      }),
    );
  }

  addFlags(path: string, uids: number[], flags: string[]): Promise<void> {
    if (flags.some((f) => f.toLowerCase() === '\\deleted')) {
      return Promise.reject(
        new MpwError('permission_denied', 'Setting the \\Deleted flag is not allowed (no permanent delete).'),
      );
    }
    if (uids.length === 0 || flags.length === 0) return Promise.resolve();
    return this.run((c) =>
      this.withLock(c, path, false, async () => {
        const ok = await c.messageFlagsAdd(toUidSet(uids), flags, { uid: true });
        if (!ok) throw new MpwError('unknown', `The server refused to add flags in ${path}.`);
      }),
    );
  }

  removeFlags(path: string, uids: number[], flags: string[]): Promise<void> {
    if (uids.length === 0 || flags.length === 0) return Promise.resolve();
    return this.run((c) =>
      this.withLock(c, path, false, async () => {
        const ok = await c.messageFlagsRemove(toUidSet(uids), flags, { uid: true });
        if (!ok) throw new MpwError('unknown', `The server refused to remove flags in ${path}.`);
      }),
    );
  }

  move(path: string, uids: number[], destination: string): Promise<void> {
    if (uids.length === 0) return Promise.resolve();
    return this.run((c) =>
      this.withLock(c, path, false, async () => {
        if (!c.capabilities.has('MOVE')) {
          // imapflow would emulate MOVE with COPY + \Deleted + EXPUNGE. This backend never expunges.
          throw new MpwError(
            'unsupported',
            'The server does not support IMAP MOVE; refusing to emulate it.',
            {
              hint: 'Moving needs the MOVE extension (RFC 6851). Nothing was changed.',
            },
          );
        }
        const res = await c.messageMove(toUidSet(uids), destination, { uid: true });
        if (!res) throw new MpwError('unknown', `The server refused to move the messages to ${destination}.`);
      }),
    );
  }

  append(path: string, raw: Buffer | string, flags: string[]): Promise<{ uid?: number }> {
    if (flags.some((f) => f.toLowerCase() === '\\deleted')) {
      return Promise.reject(
        new MpwError('permission_denied', 'Setting the \\Deleted flag is not allowed (no permanent delete).'),
      );
    }
    return this.run(async (c) => {
      const res = await c.append(path, raw, flags);
      if (!res) throw new MpwError('unknown', `The server refused to store the message in ${path}.`);
      return res.uid !== undefined ? { uid: res.uid } : {};
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    try {
      this.clearIdleTimer();
      const pending = this.connecting;
      if (pending) await pending.catch(() => undefined);
      await this.disconnect();
    } finally {
      this.closed = false;
    }
  }

  // ---- connection management ------------------------------------------------------------------

  /** Runs `fn` on a live connection; tracks in-flight work so the idle timer never cuts it off. */
  private async run<T>(fn: (c: ImapClientLike) => Promise<T>): Promise<T> {
    this.inflight++;
    this.clearIdleTimer();
    let client: ImapClientLike | undefined;
    try {
      client = await this.ensureConnected();
      return await fn(client);
    } catch (err) {
      throw mapError(err);
    } finally {
      if (client && !client.usable && this.client === client) this.client = undefined;
      this.inflight--;
      if (this.inflight === 0) this.armIdleTimer();
    }
  }

  private async withLock<T>(
    c: ImapClientLike,
    path: string,
    readOnly: boolean,
    fn: (uidValidity: number) => Promise<T>,
  ): Promise<T> {
    const lock = await c.getMailboxLock(path, { readOnly });
    try {
      const mb = c.mailbox;
      return await fn(mb ? Number(mb.uidValidity) : 0);
    } finally {
      lock.release();
    }
  }

  private ensureConnected(): Promise<ImapClientLike> {
    if (this.closed) {
      return Promise.reject(new MpwError('unknown', 'IMAP backend is closed.'));
    }
    if (this.client?.usable) return Promise.resolve(this.client);
    this.connecting ??= this.connectWithRetry().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private async connectWithRetry(): Promise<ImapClientLike> {
    const attempts = Math.max(1, this.opts.maxConnectAttempts ?? 3);
    const base = this.opts.backoffBaseMs ?? 500;
    const sleep = this.opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    let lastError: MpwError | undefined;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (this.closed) throw new MpwError('unknown', 'IMAP backend was closed during connect.');
      if (attempt > 0) await sleep(base * 2 ** (attempt - 1));
      if (this.closed) throw new MpwError('unknown', 'IMAP backend was closed during connect.');
      const factory = this.opts.clientFactory ?? defaultFactory;
      const password = await this.opts.getPassword();
      const client = factory(this.buildOptions(password));
      client.on('error', (err: unknown) => {
        log.warn('IMAP connection error', { message: err instanceof Error ? err.message : String(err) });
        if (this.client === client) this.client = undefined;
      });
      client.on('close', () => {
        if (this.client === client) this.client = undefined;
      });
      try {
        await client.connect();
        if (this.closed) {
          try {
            client.close();
          } catch {
            // ignore
          }
          throw new MpwError('unknown', 'IMAP backend was closed during connect.');
        }
        this.client = client;
        return client;
      } catch (err) {
        try {
          client.close();
        } catch {
          // ignore: the connection never came up
        }
        if (this.closed) throw classifyError(err);
        lastError = classifyError(err);
        if (NO_RETRY.has(lastError.category)) throw lastError;
        log.warn('IMAP connect failed', { attempt: attempt + 1, category: lastError.category });
      }
    }
    throw lastError ?? new MpwError('unknown', 'Could not connect to the IMAP server.');
  }

  private buildOptions(password: string): ImapFlowOptions {
    const { host, port, security } = this.opts.endpoint;
    const sni = net.isIP(host) === 0 ? { servername: host } : {};
    const options: ImapFlowOptions = {
      host,
      port,
      secure: security === 'tls',
      ...sni,
      auth: { user: this.opts.username, pass: password },
      tls: { rejectUnauthorized: !this.opts.insecureTls, ...sni },
      logger: imapLogger,
      disableAutoIdle: true,
      connectionTimeout: 20_000,
      greetingTimeout: 20_000,
      socketTimeout: 60_000,
    };
    // STARTTLS must be REQUIRED: never fall back to a plaintext login.
    if (security === 'starttls') options.doSTARTTLS = true;
    return options;
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    if (!this.client) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.inflight === 0) void this.disconnect();
    }, this.idleMs);
    this.idleTimer.unref();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  private async disconnect(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    if (!client) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        client.logout(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('IMAP logout timeout')), 3000);
          timer.unref();
        }),
      ]);
    } catch {
      try {
        client.close();
      } catch {
        // already closed
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // ---- search helpers -------------------------------------------------------------------------

  private nonAsciiFields(c: SearchCriteria): ('from' | 'to' | 'subject' | 'text')[] {
    const fields: ('from' | 'to' | 'subject' | 'text')[] = [];
    for (const key of ['from', 'to', 'subject', 'text'] as const) {
      const v = c[key];
      if (v !== undefined && !isAscii(v)) fields.push(key);
    }
    return fields;
  }

  /** Builds the imapflow query; `omit` drops string criteria (used by the client-side fallback). */
  private toQuery(c: SearchCriteria, omit: readonly string[] = []): SearchObject {
    const q: SearchObject = {};
    if (c.from !== undefined && !omit.includes('from')) q.from = c.from;
    if (c.to !== undefined && !omit.includes('to')) q.to = c.to;
    if (c.subject !== undefined && !omit.includes('subject')) q.subject = c.subject;
    if (c.text !== undefined && !omit.includes('text')) q.text = c.text;
    if (c.since !== undefined) q.since = c.since;
    if (c.before !== undefined) q.before = c.before;
    if (c.seen !== undefined) q.seen = c.seen;
    if (c.flagged !== undefined) q.flagged = c.flagged;
    return q;
  }

  /**
   * The server rejected a UTF-8 search: narrow with the ASCII-safe criteria, then filter the newest
   * 500 envelopes locally. `text` can only be matched against envelope fields here (known limitation).
   */
  private async clientSideSearch(
    c: ImapClientLike,
    uidValidity: number,
    criteria: SearchCriteria,
    nonAscii: ('from' | 'to' | 'subject' | 'text')[],
  ): Promise<SearchResult> {
    const narrowed = await c.search(this.toQuery(criteria, nonAscii), { uid: true });
    if (!Array.isArray(narrowed)) throw new MpwError('unknown', 'The server rejected the search request.');
    const newest = [...new Set(narrowed)].sort((a, b) => b - a).slice(0, FALLBACK_SCAN_LIMIT);
    if (newest.length === 0) return { uidValidity, uids: [], clientSideFilter: true };

    const matching: number[] = [];
    for await (const msg of c.fetch(toUidSet(newest), { uid: true, envelope: true }, { uid: true })) {
      const t = envelopeText(msg.envelope);
      const ok = nonAscii.every((field) => {
        const needle = criteria[field] as string;
        if (field === 'text') return includesCi(`${t.subject} ${t.from} ${t.to} ${t.cc}`, needle);
        return includesCi(t[field], needle);
      });
      if (ok) matching.push(msg.uid);
    }
    return { uidValidity, uids: matching.sort((a, b) => b - a), clientSideFilter: true };
  }

  private toEnvelope(msg: FetchMessageObject, folder: string, uidValidity: number): EnvelopeSummary {
    const env = msg.envelope;
    const out: EnvelopeSummary = {
      uid: msg.uid,
      uidValidity,
      folder,
      from: toAddresses(env?.from),
      to: toAddresses(env?.to),
      cc: toAddresses(env?.cc),
      replyTo: toAddresses(env?.replyTo),
      subject: env?.subject ?? '',
      flags: [...(msg.flags ?? [])],
      size: msg.size ?? 0,
      hasAttachments: structureHasAttachment(msg.bodyStructure),
    };
    if (env?.messageId) out.messageId = env.messageId;
    if (env?.inReplyTo) out.inReplyTo = env.inReplyTo;
    if (env?.date) {
      const d = new Date(env.date);
      if (!Number.isNaN(d.getTime())) out.date = d.toISOString();
    }
    return out;
  }
}

function isServerRefusal(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { responseStatus?: unknown; serverResponseCode?: unknown };
  return (
    e.responseStatus === 'NO' ||
    e.responseStatus === 'BAD' ||
    String(e.serverResponseCode).toUpperCase() === 'BADCHARSET'
  );
}
