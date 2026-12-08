import { z } from 'zod';
import { MpwError } from '../errors.js';
import { toolResult } from './result.js';
import { messageIdsArg, prepareGroups, resolveBulkRefs } from './shared.js';
import type { ToolDefinition } from './index.js';

const inputSchema = {
  ids: messageIdsArg,
  seen: z
    .boolean()
    .optional()
    .describe('true = mark as read, false = mark as unread. Omit to leave unchanged.'),
  flagged: z
    .boolean()
    .optional()
    .describe('true = star/flag, false = remove the star. Omit to leave unchanged.'),
};

export const markMessagesTool: ToolDefinition = {
  name: 'mark_messages',
  permission: 'organize',
  title: 'Mark messages read/unread or flagged',
  description:
    'Set or clear the read (seen) and starred (flagged) state of up to 50 messages. At least one of `seen` or ' +
    '`flagged` is required. Cannot delete anything.',
  inputSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  async handler(args: z.infer<z.ZodObject<typeof inputSchema>>, ctx) {
    if (args.seen === undefined && args.flagged === undefined) {
      throw new MpwError('unsupported', 'Nothing to do: set `seen` and/or `flagged`.', {
        hint: 'Provide `seen` (boolean) and/or `flagged` (boolean).',
      });
    }
    const { accountId, refs } = resolveBulkRefs(args.ids);
    const account = ctx.account(accountId);
    const backend = await ctx.getBackend(accountId);
    const groups = await prepareGroups(backend, account, refs);

    const changes: [string, boolean | undefined][] = [
      ['\\Seen', args.seen],
      ['\\Flagged', args.flagged],
    ];
    let updated = 0;
    for (const g of groups) {
      for (const [flag, on] of changes) {
        if (on === undefined) continue;
        if (on) await backend.addFlags(g.folder, g.uids, [flag]);
        else await backend.removeFlags(g.folder, g.uids, [flag]);
      }
      updated += g.uids.length;
    }
    return toolResult({ updated });
  },
};
