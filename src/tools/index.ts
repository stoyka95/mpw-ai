import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { z } from 'zod';
import type { ToolContext } from '../context.js';
import type { Permission } from '../config/schema.js';
import { accountStatusTool } from './account-status.js';
import { createDraftTool } from './create-draft.js';
import { getMessageTool } from './get-message.js';
import { listAccountsTool } from './list-accounts.js';
import { listAttachmentsTool } from './list-attachments.js';
import { listFoldersTool } from './list-folders.js';
import { markMessagesTool } from './mark-messages.js';
import { moveMessagesTool } from './move-messages.js';
import { readAttachmentTool } from './read-attachment.js';
import { requestSendTool } from './request-send.js';
import { searchMessagesTool } from './search-messages.js';
import { trashMessagesTool } from './trash-messages.js';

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
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each tool narrows `args` to its own zod shape
  handler(args: any, ctx: ToolContext): Promise<CallToolResult>;
}

/** Every tool of this server (Plan §7). Registration per account permission happens in server.ts. */
export const TOOL_DEFINITIONS: ToolDefinition[] = [
  listAccountsTool,
  accountStatusTool,
  listFoldersTool,
  searchMessagesTool,
  getMessageTool,
  listAttachmentsTool,
  readAttachmentTool,
  createDraftTool,
  markMessagesTool,
  moveMessagesTool,
  trashMessagesTool,
  requestSendTool,
];

/** Names of the tools that need only the (always implied) 'read' permission. */
export const READ_TOOLS: string[] = TOOL_DEFINITIONS.filter((d) => d.permission === 'read').map(
  (d) => d.name,
);
