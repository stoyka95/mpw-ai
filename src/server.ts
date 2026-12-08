import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { ToolContext } from './context.js';
import { classifyError, MpwError } from './errors.js';
import { decodeMessageId } from './ids.js';
import { log } from './log.js';
import { hasPermission } from './security/policy.js';
import { auditExtrasOf, toolError } from './tools/result.js';
import { TOOL_DEFINITIONS, type ToolDefinition } from './tools/index.js';
import { readVersion } from './version.js';

export { toolError, toolResult } from './tools/result.js';

/** Ids a call refers to: `id` and/or `ids` (bulk). */
function messageIdsOf(args: Record<string, unknown>): string[] {
  const ids: string[] = [];
  if (typeof args['id'] === 'string') ids.push(args['id']);
  if (Array.isArray(args['ids'])) ids.push(...args['ids'].filter((v): v is string => typeof v === 'string'));
  return ids;
}

/**
 * Target account: `args.account`, else the account encoded in the message ids, else the default one.
 * Every id must belong to that account: a message id can never be used to reach another account than
 * the one whose permission was checked.
 */
function resolveTargetAccount(args: Record<string, unknown>, ctx: ToolContext): string {
  const explicit =
    typeof args['account'] === 'string' && args['account'] !== '' ? args['account'] : undefined;
  const accounts = new Set(messageIdsOf(args).map((id) => decodeMessageId(id).account));
  if (accounts.size > 1) {
    throw new MpwError('invalid_id', 'All message ids in one call must belong to the same account.');
  }
  const [fromIds] = accounts;
  if (explicit !== undefined && fromIds !== undefined && explicit !== fromIds) {
    throw new MpwError('invalid_id', 'The message ids do not belong to the requested account.');
  }
  return explicit ?? fromIds ?? ctx.defaultAccountId();
}

function wrapHandler(def: ToolDefinition, ctx: ToolContext) {
  return async (rawArgs: unknown): Promise<CallToolResult> => {
    const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>;
    let accountId: string | undefined;
    const ids = messageIdsOf(args);
    const audit = (entry: Parameters<ToolContext['audit']['write']>[0]): void => {
      try {
        ctx.audit.write(entry);
      } catch (err) {
        log.warn('audit write failed', { error: err instanceof Error ? err.message : String(err) });
      }
    };
    try {
      accountId = resolveTargetAccount(args, ctx);
      const account = ctx.account(accountId);
      if (!hasPermission(account, def.permission)) {
        throw new MpwError(
          'permission_denied',
          `Account "${accountId}" does not have the "${def.permission}" permission.`,
          { hint: `Grant "${def.permission}" in the account's permissions in the MPW AI config.` },
        );
      }
      ctx.rateLimiter.check(accountId);
      const result = await def.handler(args, ctx);
      audit({
        tool: def.name,
        account: accountId,
        ...(ids.length ? { messageIds: ids } : {}),
        result: result.isError ? 'error' : 'ok',
        ...auditExtrasOf(result),
      });
      return result;
    } catch (err) {
      const e = classifyError(err);
      audit({
        tool: def.name,
        ...(accountId ? { account: accountId } : {}),
        ...(ids.length ? { messageIds: ids } : {}),
        result: e.category === 'permission_denied' || e.category === 'folder_denied' ? 'denied' : 'error',
        errorCategory: e.category,
      });
      return toolError(e);
    }
  };
}

export interface CreateServerOptions {
  version?: string;
  /** Override the tool set (tests). Defaults to TOOL_DEFINITIONS. */
  tools?: ToolDefinition[];
}

/**
 * Builds the MCP server. A tool is registered only if SOME account grants its permission, so a
 * default (read-only) configuration exposes exactly the read tools.
 */
export function createServer(ctx: ToolContext, opts: CreateServerOptions = {}): McpServer {
  const server = new McpServer(
    { name: 'mpw-ai', version: opts.version ?? readVersion() },
    // Advertise the tools capability (and answer tools/list) even when no tool is registered.
    { capabilities: { tools: {} } },
  );
  const accounts = Object.values(ctx.config.accounts);

  for (const def of opts.tools ?? TOOL_DEFINITIONS) {
    if (!accounts.some((a) => hasPermission(a, def.permission))) continue;
    const run = wrapHandler(def, ctx);
    const hasInput = Object.keys(def.inputSchema).length > 0;
    const config = {
      title: def.title,
      description: def.description,
      annotations: def.annotations,
    };
    if (hasInput) {
      server.registerTool(def.name, { ...config, inputSchema: def.inputSchema }, (args: unknown) =>
        run(args),
      );
    } else {
      server.registerTool(def.name, config, () => run({}));
    }
  }
  return server;
}
