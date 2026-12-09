import type { AccountConfig, AppConfig } from './config/schema.js';
import type { MailBackend } from './backend/types.js';
import { ImapBackend } from './backend/imap.js';
import { auditPath as defaultAuditPath, outboxDir as defaultOutboxDir } from './config/paths.js';
import { getPassword } from './config/secrets.js';
import { AuditLog } from './audit.js';
import { MpwError } from './errors.js';
import { Outbox } from './outbox/outbox.js';
import { log } from './log.js';
import { resolveEndpoints } from './providers/detect.js';
import { RateLimiter, isFolderAllowed } from './security/policy.js';
import { resolveSpecialFolders, type SpecialResolution } from './backend/special-resolve.js';

/** What `request_send` needs from the outbox. The real `Outbox` (src/outbox/outbox.ts) satisfies it. */
export interface OutboxRequestInput {
  account: string;
  from: string;
  to: string[];
  cc: string[];
  subject: string;
  body: string;
  inReplyTo?: string;
}
export interface OutboxPort {
  create(req: OutboxRequestInput): { id: string; expiresAt: string };
  sentInLastHour(account: string): number;
}

/**
 * Runtime services of the tools. `audit` and `rateLimiter` are the real classes narrowed to the one
 * method the tools use, so tests can pass a recording stub.
 */
export interface ToolContext {
  config: AppConfig;
  /** Lazy; throws MpwError('not_found') for an unknown account. */
  getBackend(accountId: string): Promise<MailBackend>;
  /** Throws MpwError('not_found') for an unknown account. */
  account(accountId: string): AccountConfig;
  /** First account id. */
  defaultAccountId(): string;
  outbox: OutboxPort;
  audit: Pick<AuditLog, 'write'>;
  rateLimiter: Pick<RateLimiter, 'check'>;
  /**
   * IMAP host the account's backend was resolved to (known once `getBackend` has run); used to decide which
   * Authentication-Results headers come from the account's own mail server.
   */
  endpointHost?(accountId: string): string | undefined;
  /**
   * Active special folders (Drafts/Sent/Trash/Junk/Archive) of the account, resolved once per server lifetime
   * (config overrides > SPECIAL-USE > most recent among duplicates, see backend/special-resolve.ts). Optional so
   * test stubs need not provide it; tools go through `specialFoldersOf` in tools/shared.ts.
   */
  specialFolders?(accountId: string): Promise<SpecialResolution>;
  /** Mini doctor; optional. */
  accountStatus?(accountId: string): Promise<unknown>;
  /** Closes every backend connection that was opened. Safe to call more than once. */
  closeAll?(): Promise<void>;
}

export interface BuildContextOptions {
  config: AppConfig;
  backendFactory?: (id: string, acc: AccountConfig) => Promise<MailBackend>;
  outboxDir?: string;
  /** `null` disables the audit file (in-memory only, tests); default = state dir. */
  auditPath?: string | null;
  /** Test seam: replaces the file-based outbox. */
  outbox?: OutboxPort;
  /** Test seam: IMAP host per account id for custom `backendFactory`s (the default factory reports its own). */
  endpointHosts?: Record<string, string>;
}

/** Default backend: endpoint detection (no password involved) + a lazy imapflow connection. */
export async function defaultBackendFactory(
  id: string,
  acc: AccountConfig,
  onResolved?: (host: string) => void,
): Promise<MailBackend> {
  const resolved = await resolveEndpoints(acc);
  onResolved?.(resolved.imap.host);
  log.info('mail endpoint resolved', {
    account: id,
    host: resolved.imap.host,
    port: resolved.imap.port,
    security: resolved.imap.security,
    detectedBy: resolved.detectedBy,
  });
  if (acc.insecureTls) {
    log.warn('TLS certificate validation is DISABLED for this account (insecureTls)', { account: id });
  }
  return new ImapBackend({
    accountId: id,
    endpoint: resolved.imap,
    username: acc.username ?? acc.email,
    getPassword: () => getPassword(acc),
    insecureTls: acc.insecureTls,
  });
}

/** Runtime wiring: backends (one per account, created lazily), outbox, audit log and rate limiter. */
export async function buildContext(opts: BuildContextOptions): Promise<ToolContext> {
  const { config } = opts;
  const endpointHosts = new Map<string, string>(Object.entries(opts.endpointHosts ?? {}));
  const factory =
    opts.backendFactory ??
    ((id: string, acc: AccountConfig) =>
      defaultBackendFactory(id, acc, (host) => void endpointHosts.set(id, host)));

  let outbox = opts.outbox;
  if (!outbox) {
    outbox = new Outbox(opts.outboxDir ?? defaultOutboxDir());
  }
  const audit = new AuditLog(opts.auditPath === undefined ? defaultAuditPath() : opts.auditPath);
  const rateLimiter = new RateLimiter(config.limits.toolCallsPerMinute);

  const backends = new Map<string, Promise<MailBackend>>();

  const account = (accountId: string): AccountConfig => {
    const acc = Object.hasOwn(config.accounts, accountId) ? config.accounts[accountId] : undefined;
    if (!acc) {
      const known = Object.keys(config.accounts).join(', ');
      throw new MpwError('not_found', `Unknown account "${accountId.slice(0, 100)}".`, {
        hint: `Configured accounts: ${known}. Use list_accounts.`,
      });
    }
    return acc;
  };

  const defaultAccountId = (): string => {
    const first = Object.keys(config.accounts)[0];
    if (first === undefined) throw new MpwError('config', 'No accounts are configured.');
    return first;
  };

  const getBackend = async (accountId: string): Promise<MailBackend> => {
    const acc = account(accountId);
    let backend = backends.get(accountId);
    if (!backend) {
      backend = factory(accountId, acc);
      backends.set(accountId, backend);
      // A failed creation (DNS, config) must not be cached forever.
      backend.catch(() => {
        if (backends.get(accountId) === backend) backends.delete(accountId);
      });
    }
    return backend;
  };

  const closeAll = async (): Promise<void> => {
    const pending = [...backends.values()];
    backends.clear();
    specials.clear();
    await Promise.all(
      pending.map(async (p) => {
        try {
          await (await p).close();
        } catch (err) {
          log.warn('error while closing a mail backend', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }),
    );
  };

  const specials = new Map<string, Promise<SpecialResolution>>();
  const specialFolders = (accountId: string): Promise<SpecialResolution> => {
    const acc = account(accountId);
    let pending = specials.get(accountId);
    if (!pending) {
      pending = (async () => {
        const backend = await getBackend(accountId);
        const folders = await backend.listFolders();
        return resolveSpecialFolders(backend, folders, acc.folders.special ?? {}, {
          isAllowed: (path) => isFolderAllowed(acc, path),
        });
      })();
      specials.set(accountId, pending);
      // A failed resolution (connection, bad override) must not be cached forever.
      pending.catch(() => {
        if (specials.get(accountId) === pending) specials.delete(accountId);
      });
    }
    return pending;
  };

  const endpointHost = (accountId: string): string | undefined => endpointHosts.get(accountId);

  return {
    config,
    getBackend,
    account,
    defaultAccountId,
    outbox,
    audit,
    rateLimiter,
    endpointHost,
    specialFolders,
    closeAll,
  };
}
