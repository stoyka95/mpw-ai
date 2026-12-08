import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { DEFAULT_LIMITS } from './config/schema.js';
import { loadConfig } from './config/loader.js';
import { buildContext, type ToolContext } from './context.js';
import { classifyError, MpwError } from './errors.js';
import { log } from './log.js';
import { createServer } from './server.js';
import { readVersion } from './version.js';

/**
 * A context with no accounts: the server starts without any config and exposes zero tools.
 * Used by tests; `serve()` itself loads the real configuration.
 */
export function emptyContext(): ToolContext {
  const noAccounts = (): never => {
    throw new MpwError('not_found', 'No accounts are configured.', { hint: 'Run `mpw-ai init`.' });
  };
  return {
    config: { accounts: {}, limits: { ...DEFAULT_LIMITS }, source: 'env' },
    getBackend: () => Promise.reject(new MpwError('not_found', 'No accounts are configured.')),
    account: noAccounts,
    defaultAccountId: noAccounts,
    outbox: {
      create: noAccounts,
      sentInLastHour: () => 0,
    },
    audit: { write: () => undefined },
    rateLimiter: { check: () => undefined },
  };
}

/** Logs a startup failure on stderr (never stdout: it belongs to the MCP protocol). */
function reportStartupError(err: unknown): void {
  const e = classifyError(err);
  log.error(`${e.message}${e.hint ? ` (${e.hint})` : ''}`, { category: e.category });
}

/**
 * Starts the MCP server on stdio: loadConfig -> buildContext -> createServer -> transport.
 * A configuration problem is logged on stderr and ends the process with exit code 1.
 * stdout is reserved for the protocol; everything else goes to stderr.
 */
export async function serve(given?: ToolContext): Promise<void> {
  let ctx: ToolContext;
  try {
    ctx = given ?? (await buildContext({ config: await loadConfig() }));
  } catch (err) {
    reportStartupError(err);
    process.exit(1);
  }

  for (const [id, account] of Object.entries(ctx.config.accounts)) {
    if (account.insecureTls) {
      log.warn('insecureTls is enabled: TLS certificates of this account are NOT validated', { account: id });
    }
  }

  const server = createServer(ctx, { version: readVersion() });
  const transport = new StdioServerTransport();

  let closing = false;
  const shutdown = async (reason: string): Promise<void> => {
    if (closing) return;
    closing = true;
    log.info('shutting down', { reason });
    try {
      await server.close();
    } catch (err) {
      log.warn('error while closing server', { error: err instanceof Error ? err.message : String(err) });
    }
    try {
      await ctx.closeAll?.();
    } catch (err) {
      log.warn('error while closing mail backends', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.stdin.once('end', () => void shutdown('stdin closed'));

  await server.connect(transport);
  const accounts = Object.keys(ctx.config.accounts);
  log.info('mpw-ai MCP server ready on stdio', { version: readVersion(), accounts });
}
