import { z } from 'zod';
import { mapSpecialFolders } from '../backend/special-folders.js';
import { MpwError } from '../errors.js';
import { assertFolderAllowed, hasPermission } from '../security/policy.js';
import { toolResult } from './result.js';
import { messageIdsArg, prepareGroups, resolveBulkRefs } from './shared.js';
import type { ToolDefinition } from './index.js';

const inputSchema = {
  ids: messageIdsArg,
  toFolder: z.string().min(1).max(500).describe('Destination folder path from list_folders.'),
};

export const moveMessagesTool: ToolDefinition = {
  name: 'move_messages',
  permission: 'organize',
  title: 'Move messages to another folder',
  description:
    'Move up to 50 messages to another existing folder (e.g. to archive or file them). Both the source ' +
    'folders and the destination must be allowed by the account policy. Moving to the Trash folder requires ' +
    'the separate "trash" permission: use trash_messages for that. Message ids change after a move; search ' +
    'again to get the new ones.',
  inputSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  async handler(args: z.infer<z.ZodObject<typeof inputSchema>>, ctx) {
    const { accountId, refs } = resolveBulkRefs(args.ids);
    const account = ctx.account(accountId);
    assertFolderAllowed(account, args.toFolder);
    const backend = await ctx.getBackend(accountId);

    const trash = mapSpecialFolders(await backend.listFolders()).trash;
    if (
      trash !== undefined &&
      trash.toLowerCase() === args.toFolder.toLowerCase() &&
      !hasPermission(account, 'trash')
    ) {
      throw new MpwError(
        'permission_denied',
        `Account "${accountId}" does not have the "trash" permission, which is needed to move messages to the Trash folder.`,
        { hint: 'Grant "trash" in the account permissions in the MPW AI config.' },
      );
    }

    const groups = await prepareGroups(backend, account, refs);
    let moved = 0;
    for (const g of groups) {
      if (g.folder === args.toFolder) continue;
      await backend.move(g.folder, g.uids, args.toFolder);
      moved += g.uids.length;
    }
    return toolResult({ moved, toFolder: args.toFolder });
  },
};
