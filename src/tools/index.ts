import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { z } from 'zod';
import type { ToolContext } from '../context.js';
import type { Permission } from '../config/schema.js';

export interface ToolDefinition {
  name: string;
  permission: Permission;
  title: string;
  description: string;
  /** Zod raw shape, as expected by `McpServer.registerTool`. */
  inputSchema: Record<string, z.ZodTypeAny>;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handler(args: any, ctx: ToolContext): Promise<CallToolResult>;
}

/** Every tool of this server. Phase 1: none yet; tool files are added in Phase 4. */
export const TOOL_DEFINITIONS: ToolDefinition[] = [];

/** Names of the tools that need only the (always implied) 'read' permission. */
export const READ_TOOLS: string[] = TOOL_DEFINITIONS.filter((d) => d.permission === 'read').map(
  (d) => d.name,
);
