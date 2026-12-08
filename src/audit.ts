import { appendFileSync, chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { log } from './log.js';

export interface AuditEntry {
  ts: string;
  tool: string;
  account?: string;
  messageIds?: string[];
  result: 'ok' | 'error' | 'denied';
  errorCategory?: string;
  outboxId?: string;
}

const MAX_STRING = 200;
const MAX_IDS = 200;

function short(value: unknown): string | undefined {
  return typeof value === 'string' ? value.slice(0, MAX_STRING) : undefined;
}

/**
 * Append-only JSONL audit trail. Only the whitelisted fields of AuditEntry are ever written: bodies,
 * subjects and recipient addresses cannot end up here even if a caller passes them as extra keys.
 * File mode 0600, directory 0700. Never throws.
 */
export class AuditLog {
  readonly entries?: AuditEntry[];
  private initialised = false;
  private warned = false;

  constructor(
    private readonly path: string | null,
    private readonly now: () => Date = () => new Date(),
  ) {
    if (path === null) this.entries = [];
  }

  write(e: Omit<AuditEntry, 'ts'>): void {
    try {
      const entry = this.toEntry(e);
      if (this.path === null) {
        this.entries?.push(entry);
        return;
      }
      if (!this.initialised) {
        mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
        this.initialised = true;
      }
      appendFileSync(this.path, JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: 0o600 });
      if (!this.chmodded) {
        this.chmodded = true;
        try {
          chmodSync(this.path, 0o600);
        } catch {
          /* best effort (e.g. non-POSIX file systems) */
        }
      }
    } catch (err) {
      if (!this.warned) {
        this.warned = true;
        log.warn('audit log write failed; further failures are not reported', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  private chmodded = false;

  private toEntry(e: Omit<AuditEntry, 'ts'>): AuditEntry {
    const raw = e as unknown as Record<string, unknown>;
    const result = raw['result'] === 'ok' || raw['result'] === 'denied' ? raw['result'] : 'error';
    const entry: AuditEntry = { ts: this.now().toISOString(), tool: short(raw['tool']) ?? 'unknown', result };
    const account = short(raw['account']);
    if (account !== undefined) entry.account = account;
    const ids = raw['messageIds'];
    if (Array.isArray(ids)) {
      entry.messageIds = ids
        .filter((v): v is string => typeof v === 'string')
        .slice(0, MAX_IDS)
        .map((v) => v.slice(0, MAX_STRING));
    }
    const category = short(raw['errorCategory']);
    if (category !== undefined) entry.errorCategory = category;
    const outboxId = short(raw['outboxId']);
    if (outboxId !== undefined) entry.outboxId = outboxId;
    return entry;
  }
}
