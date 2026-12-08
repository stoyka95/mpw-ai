import { toolResult } from './result.js';
import type { ToolDefinition } from './index.js';

export const listAccountsTool: ToolDefinition = {
  name: 'list_accounts',
  permission: 'read',
  title: 'List mail accounts',
  description:
    'List the mail accounts configured in MPW AI: id, e-mail address, granted permissions and provider. ' +
    'Use the returned id as the `account` argument of the other tools. Never returns passwords or server secrets.',
  inputSchema: {},
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async handler(_args, ctx) {
    const accounts = Object.entries(ctx.config.accounts).map(([id, acc]) => ({
      id,
      email: acc.email,
      permissions: acc.permissions,
      provider: acc.provider ?? null,
    }));
    return toolResult(accounts);
  },
};
