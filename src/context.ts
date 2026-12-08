import type { AccountConfig, AppConfig } from './config/schema.js';
import type { MailBackend } from './backend/types.js';
import { MpwError } from './errors.js';

// NOTE (Phase 1): `Outbox`, `AuditLog` and `RateLimiter` are implemented by other modules
// (outbox/outbox.ts, audit.ts, security/policy.ts). Until they exist, ToolContext depends on these
// minimal structural ports, which the real classes satisfy. Swap them for the real class types
// (ARCHITECTURE.md section 10) when wiring the tools.

/** Subset of AuditEntry (ARCHITECTURE.md section 8) accepted by `AuditLog.write`. */
export interface AuditWriteInput {
  tool: string;
  account?: string;
  messageIds?: string[];
  result: 'ok' | 'error' | 'denied';
  errorCategory?: string;
  outboxId?: string;
}
export interface AuditPort {
  write(entry: AuditWriteInput): void;
}
export interface RateLimiterPort {
  /** Throws MpwError('rate_limited') when the budget for `key` is exhausted. */
  check(key: string): void;
}
/** Placeholder for the real `Outbox` class (src/outbox/outbox.ts). */
export type OutboxPort = object;

export interface ToolContext {
  config: AppConfig;
  /** Lazy; throws MpwError('not_found') for an unknown account. */
  getBackend(accountId: string): Promise<MailBackend>;
  /** Throws MpwError('not_found') for an unknown account. */
  account(accountId: string): AccountConfig;
  /** First account id. */
  defaultAccountId(): string;
  outbox: OutboxPort;
  audit: AuditPort;
  rateLimiter: RateLimiterPort;
  /** Mini doctor; optional. */
  accountStatus?(accountId: string): Promise<unknown>;
}

export interface BuildContextOptions {
  config: AppConfig;
  backendFactory?: (id: string, acc: AccountConfig) => Promise<MailBackend>;
  outboxDir?: string;
  auditPath?: string | null;
}

/** Runtime wiring. Implemented by the tools developer (Phase 4). */
export async function buildContext(_opts: BuildContextOptions): Promise<ToolContext> {
  throw new MpwError('unsupported', 'not implemented yet');
}
