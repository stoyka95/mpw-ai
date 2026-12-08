/**
 * In-memory MailBackend for tests. It records every backend call in `calls`, parses raw messages
 * with mailparser for search/envelopes and, like the contract demands, has NO expunge/delete.
 */
import { simpleParser } from 'mailparser';
import type { AddressObject, EmailAddress, ParsedMail } from 'mailparser';
import { MpwError } from '../errors.js';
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

export interface FakeMessage {
  uid: number;
  raw: string;
  flags: string[];
  internalDate?: Date;
}

export interface FakeFolder {
  path: string;
  specialUse?: string;
  uidValidity: number;
  messages: FakeMessage[];
}

export interface FakeBackendOptions {
  accountId?: string;
  folders: FakeFolder[];
  capabilities?: string[];
  delimiter?: string;
}

const DEFAULT_CAPABILITIES = ['IMAP4REV1', 'UIDPLUS', 'MOVE', 'SPECIAL-USE', 'UTF8=ACCEPT'];

interface FolderState {
  path: string;
  specialUse?: string;
  uidValidity: number;
  messages: FakeMessage[];
  nextUid: number;
}

function hasFlag(flags: string[], flag: string): boolean {
  const wanted = flag.toLowerCase();
  return flags.some((f) => f.toLowerCase() === wanted);
}

function flattenAddresses(value: AddressObject | AddressObject[] | undefined): Address[] {
  if (!value) return [];
  const objects = Array.isArray(value) ? value : [value];
  const out: Address[] = [];
  const visit = (entries: EmailAddress[]): void => {
    for (const e of entries) {
      if (e.group) visit(e.group);
      else if (e.address) out.push(e.name ? { name: e.name, address: e.address } : { address: e.address });
    }
  };
  for (const o of objects) visit(o.value);
  return out;
}

function addressText(addresses: Address[]): string {
  return addresses.map((a) => `${a.name ?? ''} ${a.address}`).join(' ');
}

function includesCi(haystack: string, needle: string): boolean {
  return haystack.toLowerCase().includes(needle.toLowerCase());
}

export class FakeBackend implements MailBackend {
  readonly accountId: string;
  readonly calls: { method: string; args: unknown[] }[] = [];

  private readonly folders = new Map<string, FolderState>();
  private readonly caps: string[];
  private readonly delimiter: string;
  private readonly parseCache = new Map<string, Promise<ParsedMail>>();

  constructor(opts: FakeBackendOptions) {
    this.accountId = opts.accountId ?? 'fake';
    this.caps = [...(opts.capabilities ?? DEFAULT_CAPABILITIES)];
    this.delimiter = opts.delimiter ?? '/';
    for (const f of opts.folders) {
      const messages = f.messages.map((m) => ({ ...m, flags: [...m.flags] }));
      const nextUid = messages.reduce((max, m) => Math.max(max, m.uid), 0) + 1;
      const state: FolderState = { path: f.path, uidValidity: f.uidValidity, messages, nextUid };
      if (f.specialUse !== undefined) state.specialUse = f.specialUse;
      this.folders.set(f.path, state);
    }
  }

  // ---- test helpers (not recorded in `calls`) -------------------------------------------------

  getFlags(path: string, uid: number): string[] {
    const msg = this.folder(path).messages.find((m) => m.uid === uid);
    if (!msg) throw new MpwError('not_found', `No message with UID ${uid} in ${path}`);
    return [...msg.flags];
  }

  setUidValidity(path: string, v: number): void {
    this.folder(path).uidValidity = v;
  }

  /** Adds a message to an existing folder and returns its new UID. */
  addMessage(path: string, raw: string, flags: string[] = []): number {
    const f = this.folder(path);
    const uid = f.nextUid++;
    f.messages.push({ uid, raw, flags: [...flags] });
    return uid;
  }

  // ---- MailBackend ----------------------------------------------------------------------------

  async capabilities(): Promise<string[]> {
    this.record('capabilities');
    return [...this.caps];
  }

  async listFolders(): Promise<FolderInfo[]> {
    this.record('listFolders');
    const list: FolderInfo[] = [];
    for (const f of this.folders.values()) {
      const parts = f.path.split(this.delimiter);
      const info: FolderInfo = {
        path: f.path,
        name: parts[parts.length - 1] ?? f.path,
        delimiter: this.delimiter,
        flags: f.specialUse ? [f.specialUse] : [],
        subscribed: true,
      };
      if (f.specialUse !== undefined) info.specialUse = f.specialUse;
      list.push(info);
    }
    return list;
  }

  async folderStatus(path: string): Promise<FolderStatus> {
    this.record('folderStatus', path);
    const f = this.folder(path);
    return {
      path,
      messages: f.messages.length,
      unseen: f.messages.filter((m) => !hasFlag(m.flags, '\\Seen')).length,
      uidValidity: f.uidValidity,
    };
  }

  async search(path: string, criteria: SearchCriteria): Promise<SearchResult> {
    this.record('search', path, criteria);
    const f = this.folder(path);
    const hits: number[] = [];
    for (const m of f.messages) {
      if (await this.matches(m, criteria)) hits.push(m.uid);
    }
    hits.sort((a, b) => b - a);
    return { uidValidity: f.uidValidity, uids: hits, clientSideFilter: false };
  }

  async fetchEnvelopes(path: string, uids: number[]): Promise<EnvelopeSummary[]> {
    this.record('fetchEnvelopes', path, [...uids]);
    const f = this.folder(path);
    const out: EnvelopeSummary[] = [];
    for (const uid of uids) {
      const m = f.messages.find((x) => x.uid === uid);
      if (!m) continue;
      const parsed = await this.parse(m.raw);
      const env: EnvelopeSummary = {
        uid,
        uidValidity: f.uidValidity,
        folder: path,
        from: flattenAddresses(parsed.from),
        to: flattenAddresses(parsed.to),
        cc: flattenAddresses(parsed.cc),
        replyTo: flattenAddresses(parsed.replyTo),
        subject: parsed.subject ?? '',
        flags: [...m.flags],
        size: Buffer.byteLength(m.raw, 'utf8'),
        hasAttachments: parsed.attachments.length > 0,
      };
      if (parsed.messageId) env.messageId = parsed.messageId;
      if (parsed.inReplyTo) env.inReplyTo = parsed.inReplyTo;
      const date = parsed.date ?? m.internalDate;
      if (date && !Number.isNaN(date.getTime())) env.date = date.toISOString();
      out.push(env);
    }
    return out;
  }

  async fetchSource(path: string, uid: number, maxBytes: number): Promise<RawMessage> {
    this.record('fetchSource', path, uid, maxBytes);
    const f = this.folder(path);
    const m = f.messages.find((x) => x.uid === uid);
    if (!m) throw new MpwError('not_found', `No message with UID ${uid} in ${path}`);
    // Deliberately no flag change: reading must never set \Seen.
    const full = Buffer.from(m.raw, 'utf8');
    const limit = Math.max(0, Math.floor(maxBytes));
    const truncated = full.length > limit;
    return {
      uidValidity: f.uidValidity,
      source: truncated ? full.subarray(0, limit) : full,
      truncated,
      size: full.length,
    };
  }

  async addFlags(path: string, uids: number[], flags: string[]): Promise<void> {
    this.record('addFlags', path, [...uids], [...flags]);
    assertNoDeletedFlag(flags);
    const f = this.folder(path);
    for (const m of f.messages) {
      if (!uids.includes(m.uid)) continue;
      for (const flag of flags) if (!hasFlag(m.flags, flag)) m.flags.push(flag);
    }
  }

  async removeFlags(path: string, uids: number[], flags: string[]): Promise<void> {
    this.record('removeFlags', path, [...uids], [...flags]);
    const f = this.folder(path);
    const drop = new Set(flags.map((x) => x.toLowerCase()));
    for (const m of f.messages) {
      if (!uids.includes(m.uid)) continue;
      m.flags = m.flags.filter((x) => !drop.has(x.toLowerCase()));
    }
  }

  async move(path: string, uids: number[], destination: string): Promise<void> {
    this.record('move', path, [...uids], destination);
    const src = this.folder(path);
    const dest = this.folder(destination);
    if (src === dest) return;
    const moving = src.messages.filter((m) => uids.includes(m.uid));
    src.messages = src.messages.filter((m) => !uids.includes(m.uid));
    for (const m of moving) {
      const moved: FakeMessage = { uid: dest.nextUid++, raw: m.raw, flags: [...m.flags] };
      if (m.internalDate) moved.internalDate = m.internalDate;
      dest.messages.push(moved);
    }
  }

  async append(path: string, raw: Buffer | string, flags: string[]): Promise<{ uid?: number }> {
    this.record('append', path, raw, [...flags]);
    const text = typeof raw === 'string' ? raw : raw.toString('utf8');
    return { uid: this.addMessage(path, text, flags) };
  }

  async close(): Promise<void> {
    this.record('close');
  }

  // ---- internals ------------------------------------------------------------------------------

  private record(method: string, ...args: unknown[]): void {
    this.calls.push({ method, args });
  }

  private folder(path: string): FolderState {
    const f = this.folders.get(path);
    if (!f) throw new MpwError('not_found', `Folder not found: ${path}`);
    return f;
  }

  private parse(raw: string): Promise<ParsedMail> {
    let p = this.parseCache.get(raw);
    if (!p) {
      p = simpleParser(raw);
      this.parseCache.set(raw, p);
    }
    return p;
  }

  private async matches(m: FakeMessage, c: SearchCriteria): Promise<boolean> {
    if (c.seen !== undefined && hasFlag(m.flags, '\\Seen') !== c.seen) return false;
    if (c.flagged !== undefined && hasFlag(m.flags, '\\Flagged') !== c.flagged) return false;
    const needsParse =
      c.from !== undefined ||
      c.to !== undefined ||
      c.subject !== undefined ||
      c.text !== undefined ||
      c.since !== undefined ||
      c.before !== undefined;
    if (!needsParse) return true;

    const parsed = await this.parse(m.raw);
    const from = addressText(flattenAddresses(parsed.from));
    const to = addressText(flattenAddresses(parsed.to));
    const cc = addressText(flattenAddresses(parsed.cc));
    const subject = parsed.subject ?? '';
    if (c.from !== undefined && !includesCi(from, c.from)) return false;
    if (c.to !== undefined && !includesCi(to, c.to)) return false;
    if (c.subject !== undefined && !includesCi(subject, c.subject)) return false;
    if (c.text !== undefined) {
      const html = typeof parsed.html === 'string' ? parsed.html : '';
      const haystack = [subject, from, to, cc, parsed.text ?? '', html].join('\n');
      if (!includesCi(haystack, c.text)) return false;
    }
    if (c.since !== undefined || c.before !== undefined) {
      const date = m.internalDate ?? parsed.date;
      if (!date) return false;
      if (c.since !== undefined && date.getTime() < c.since.getTime()) return false;
      if (c.before !== undefined && date.getTime() >= c.before.getTime()) return false;
    }
    return true;
  }
}

/** Defence in depth: the \Deleted flag is how IMAP prepares a permanent delete; never set it. */
function assertNoDeletedFlag(flags: string[]): void {
  if (hasFlag(flags, '\\Deleted')) {
    throw new MpwError(
      'permission_denied',
      'Setting the \\Deleted flag is not allowed (no permanent delete).',
    );
  }
}
