import { z } from 'zod';
import { mapSpecialFolders } from '../backend/special-folders.js';
import { isFolderAllowed } from '../security/policy.js';
import { toolResult } from './result.js';
import { accountArg, accountIdOf } from './shared.js';
import type { ToolDefinition } from './index.js';

const inputSchema = { account: accountArg };

function isSelectable(flags: string[]): boolean {
  return !flags.some((f) => ['\\noselect', '\\nonexistent'].includes(f.toLowerCase()));
}

export const listFoldersTool: ToolDefinition = {
  name: 'list_folders',
  permission: 'read',
  title: 'List mail folders',
  description:
    'List the mail folders the account may access (folders hidden by the account policy are omitted) with the ' +
    'number of unread and total messages. `role` marks Drafts, Sent, Trash, Junk and Archive folders. ' +
    'Counts are null if the server could not report them. Use the `path` as the `folder` argument of search_messages.',
  inputSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  async handler(args: z.infer<z.ZodObject<typeof inputSchema>>, ctx) {
    const accountId = accountIdOf(args, ctx);
    const account = ctx.account(accountId);
    const backend = await ctx.getBackend(accountId);
    const all = await backend.listFolders();
    const roles = new Map<string, string>();
    for (const [role, path] of Object.entries(mapSpecialFolders(all))) roles.set(path, role);

    const out: {
      path: string;
      name: string;
      specialUse: string | null;
      role: string | null;
      unread: number | null;
      total: number | null;
    }[] = [];
    for (const f of all) {
      if (!isFolderAllowed(account, f.path)) continue;
      let unread: number | null = null;
      let total: number | null = null;
      if (isSelectable(f.flags)) {
        try {
          const status = await backend.folderStatus(f.path);
          unread = status.unseen;
          total = status.messages;
        } catch {
          // One unreadable folder must not break the whole listing.
        }
      }
      out.push({
        path: f.path,
        name: f.name,
        specialUse: f.specialUse ?? null,
        role: roles.get(f.path) ?? null,
        unread,
        total,
      });
    }
    return toolResult(out);
  },
};
