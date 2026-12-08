import { z } from 'zod';
import { mapSpecialFolders } from '../backend/special-folders.js';
import { MpwError } from '../errors.js';
import { assertFolderAllowed } from '../security/policy.js';
import { toolResult } from './result.js';
import { messageIdsArg, prepareGroups, resolveBulkRefs } from './shared.js';
import type { ToolDefinition } from './index.js';

const inputSchema = { ids: messageIdsArg };

export const trashMessagesTool: ToolDefinition = {
  name: 'trash_messages',
  permission: 'trash',
  title: 'Move messages to the Trash folder',
  description:
    "Move up to 50 messages to the account's Trash folder. This is NOT a permanent delete: the messages stay in " +
    'Trash and the user can restore them; this server cannot delete or expunge anything. Ask the user before ' +
    'trashing messages they did not explicitly name.',
  inputSchema,
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  async handler(args: z.infer<z.ZodObject<typeof inputSchema>>, ctx) {
    const { accountId, refs } = resolveBulkRefs(args.ids);
    const account = ctx.account(accountId);
    const backend = await ctx.getBackend(accountId);

    const trash = mapSpecialFolders(await backend.listFolders()).trash;
    if (trash === undefined) {
      throw new MpwError('not_found', 'No Trash folder was found in this mailbox, so nothing was moved.', {
        hint: 'Create a folder named "Trash" (or mark one with the \\Trash attribute) in the webmail, or ask the user to delete the messages themselves.',
      });
    }
    assertFolderAllowed(account, trash);

    const groups = await prepareGroups(backend, account, refs);
    let trashed = 0;
    for (const g of groups) {
      if (g.folder === trash) continue; // already in Trash
      await backend.move(g.folder, g.uids, trash);
      trashed += g.uids.length;
    }
    return toolResult({ trashed, trashFolder: trash });
  },
};
