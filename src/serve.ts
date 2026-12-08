import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { DEFAULT_LIMITS } from './config/schema.js';
import type { ToolContext } from './context.js';
import { MpwError } from './errors.js';
import { log } from './log.js';
import { createServer } from './server.js';
import { readVersion } from './version.js';

/**
 * Phase 1 stub: a context with no accounts, so the server starts without any config and exposes
 * zero tools. Replaced by `loadConfig` + `buildContext` in Phase 4 (ARCHITECTURE.md section 11).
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
    outbox: {},
    audit: { write: () => undefined },
    rateLimiter: { check: () => undefined },
  };
}

/** Starts the MCP server on stdio. stdout is reserved for the protocol; everything else goes to stderr. */
export async function serve(ctx: ToolContext = emptyContext()): Promise<void> {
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
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.stdin.once('end', () => void shutdown('stdin closed'));

  await server.connect(transport);
  log.info('mpw-ai MCP server ready on stdio', { version: readVersion() });
}
