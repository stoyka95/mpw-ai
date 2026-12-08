import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { MpwError } from '../errors.js';

export interface OutboxRequest {
  account: string;
  from: string;
  to: string[];
  cc: string[];
  subject: string;
  body: string;
  inReplyTo?: string;
}

export interface OutboxEntry extends OutboxRequest {
  id: string; // 'ob_' + 12 random hex
  createdAt: string;
  expiresAt: string; // +24h
  sha256: string; // over canonical JSON of {account,from,to,cc,subject,body,inReplyTo}
  status: 'pending' | 'sent' | 'rejected';
  sentAt?: string;
  rejectedAt?: string;
  smtpMessageId?: string;
}

const ID_RE = /^ob_[0-9a-f]{12}$/;
const EXPIRY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

export function isValidOutboxId(id: string): boolean {
  return ID_RE.test(id);
}

/** sha256 over the canonical JSON (fixed key order, `inReplyTo` always present) of the sendable content. */
export function hashRequest(req: OutboxRequest): string {
  const canonical = JSON.stringify({
    account: req.account,
    from: req.from,
    to: req.to,
    cc: req.cc,
    subject: req.subject,
    body: req.body,
    inReplyTo: req.inReplyTo ?? null,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function isEntry(value: unknown): value is OutboxEntry {
  if (typeof value !== 'object' || value === null) return false;
  const e = value as Record<string, unknown>;
  const strArray = (v: unknown): boolean => Array.isArray(v) && v.every((x) => typeof x === 'string');
  return (
    typeof e['id'] === 'string' &&
    typeof e['account'] === 'string' &&
    typeof e['from'] === 'string' &&
    strArray(e['to']) &&
    strArray(e['cc']) &&
    typeof e['subject'] === 'string' &&
    typeof e['body'] === 'string' &&
    typeof e['createdAt'] === 'string' &&
    typeof e['expiresAt'] === 'string' &&
    typeof e['sha256'] === 'string' &&
    (e['status'] === 'pending' || e['status'] === 'sent' || e['status'] === 'rejected')
  );
}

/** File based approval queue: `<dir>/<id>.json`, files 0600, directory 0700. */
export class Outbox {
  constructor(
    private readonly dir: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private ensureDir(): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(this.dir, 0o700);
    } catch {
      /* best effort on non-POSIX file systems */
    }
  }

  private file(id: string): string {
    if (!ID_RE.test(id)) {
      throw new MpwError('not_found', 'Invalid outbox id.', {
        hint: 'Outbox ids look like ob_0123456789ab. Run `mpw-ai outbox list`.',
      });
    }
    return join(this.dir, `${id}.json`);
  }

  private write(entry: OutboxEntry): void {
    this.ensureDir();
    const target = this.file(entry.id);
    const tmp = `${target}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(entry, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
      renameSync(tmp, target);
    } catch (err) {
      try {
        unlinkSync(tmp);
      } catch {
        /* already gone or never created */
      }
      throw err;
    }
    try {
      chmodSync(target, 0o600);
    } catch {
      /* best effort */
    }
  }

  create(req: OutboxRequest): OutboxEntry {
    const created = this.now();
    const base: OutboxRequest = {
      account: req.account,
      from: req.from,
      to: [...req.to],
      cc: [...req.cc],
      subject: req.subject,
      body: req.body,
      ...(req.inReplyTo !== undefined ? { inReplyTo: req.inReplyTo } : {}),
    };
    const entry: OutboxEntry = {
      id: `ob_${randomBytes(6).toString('hex')}`,
      ...base,
      createdAt: created.toISOString(),
      expiresAt: new Date(created.getTime() + EXPIRY_MS).toISOString(),
      sha256: hashRequest(base),
      status: 'pending',
    };
    this.write(entry);
    return entry;
  }

  get(id: string): OutboxEntry {
    const file = this.file(id);
    let raw: string;
    try {
      raw = readFileSync(file, 'utf8');
    } catch (err) {
      throw new MpwError('not_found', `Outbox entry ${id} was not found.`, {
        hint: 'Run `mpw-ai outbox list`.',
        cause: err,
      });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new MpwError('config', `Outbox entry ${id} is corrupted (not valid JSON).`, { cause: err });
    }
    if (!isEntry(parsed) || parsed.id !== id) {
      throw new MpwError('config', `Outbox entry ${id} is corrupted (unexpected structure).`);
    }
    return parsed;
  }

  list(): OutboxEntry[] {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return [];
    }
    const entries: OutboxEntry[] = [];
    for (const name of names) {
      const id = name.endsWith('.json') ? name.slice(0, -5) : '';
      if (!ID_RE.test(id)) continue;
      try {
        entries.push(this.get(id));
      } catch {
        /* skip unreadable entries */
      }
    }
    return entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  }

  /** Recomputes the hash over the content; false means the file was edited after creation. */
  verify(e: OutboxEntry): boolean {
    return hashRequest(e) === e.sha256;
  }

  isExpired(e: OutboxEntry): boolean {
    const exp = Date.parse(e.expiresAt);
    return Number.isNaN(exp) || this.now().getTime() >= exp;
  }

  /** Sent entries plus pending ones created within the last hour (pending ones count as intent to send). */
  sentInLastHour(account: string, excludeId?: string): number {
    const since = this.now().getTime() - HOUR_MS;
    let n = 0;
    for (const e of this.list()) {
      if (e.account !== account || e.id === excludeId) continue;
      if (e.status === 'sent') {
        const at = Date.parse(e.sentAt ?? e.createdAt);
        if (at >= since) n++;
      } else if (e.status === 'pending' && Date.parse(e.createdAt) >= since) {
        n++;
      }
    }
    return n;
  }

  /**
   * Takes an exclusive per-entry lock (`<id>.lock`, created with O_EXCL). Returns the release function, or
   * null when another process (or an earlier crashed approval) holds it. A stale lock is never taken over
   * automatically: after a crash mid-send nobody knows whether the message left, so a human decides.
   */
  lock(id: string): (() => void) | null {
    this.ensureDir();
    this.file(id); // validates the id
    const path = join(this.dir, `${id}.lock`);
    let fd: number;
    try {
      fd = openSync(path, 'wx', 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return null;
      throw err;
    }
    closeSync(fd);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      try {
        unlinkSync(path);
      } catch {
        /* already gone */
      }
    };
  }

  markSent(id: string, smtpMessageId: string): void {
    const e = this.get(id);
    this.write({ ...e, status: 'sent', sentAt: this.now().toISOString(), smtpMessageId });
  }

  markRejected(id: string): void {
    const e = this.get(id);
    this.write({ ...e, status: 'rejected', rejectedAt: this.now().toISOString() });
  }
}
