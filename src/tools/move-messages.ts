import { z } from 'zod';
import { specialRoleByName } from '../backend/special-folders.js';
import { MpwError } from '../errors.js';
import { assertFolderAllowed, hasPermission } from '../security/policy.js';
import { toolResult } from './result.js';
import { messageIdsArg, prepareGroups, resolveBulkRefs, specialFoldersOf } from './shared.js';
import type { ToolDefinition } from './index.js';

function isTrashLike(
  dest: string,
  /** EVERY trash/junk candidate (and override) of the mailbox, not just the chosen one. */
  special: { trash: string[]; junk: string[] },
  folders: { path: string; delimiter: string }[],
): boolean {
  const d = dest.toLowerCase();
  for (const role of ['trash', 'junk'] as const) {
    for (const path of special[role]) {
      const p = path.toLowerCase();
      if (d === p) return true;
      const delimiters = new Set(['/', '.', ...folders.map((f) => f.delimiter).filter(Boolean)]);
      for (const delim of delimiters) if (d.startsWith(`${p}${delim.toLowerCase()}`)) return true;
    }
  }
  const delimiter = folders.find((f) => f.path.toLowerCase() === d)?.delimiter;
  const role =
    specialRoleByName(dest, delimiter) ?? specialRoleByName(dest, '/') ?? specialRoleByName(dest, '.');
  return role === 'trash' || role === 'junk';
}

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
    'folders and the destination must be allowed by the account policy. Moving to the Trash or Junk folder (or a ' +
    'folder below Trash or Junk, or one named like Trash/Junk) requires the separate "trash" permission: use trash_messages for that. Message ids change after a move; search ' +
    'again to get the new ones.',
  inputSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  async handler(args: z.infer<z.ZodObject<typeof inputSchema>>, ctx) {
    const { accountId, refs } = resolveBulkRefs(args.ids);
    const account = ctx.account(accountId);
    assertFolderAllowed(account, args.toFolder);
    const backend = await ctx.getBackend(accountId);

    // Trash and Junk are destinations that hide mail from the user, so they need the "trash" permission
    // (not just "organize"): the special folders themselves, anything below Trash, and any folder that is
    // named like Trash/Junk (also without a SPECIAL-USE attribute).
    const folders = await backend.listFolders();
    const { allCandidates } = await specialFoldersOf(ctx, accountId, backend);
    if (isTrashLike(args.toFolder, allCandidates, folders) && !hasPermission(account, 'trash')) {
      throw new MpwError(
        'permission_denied',
        `Account "${accountId}" does not have the "trash" permission, which is needed to move messages to the Trash or Junk folder.`,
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
