import { z } from 'zod';
import { classifyError } from '../errors.js';
import { t } from '../i18n.js';
import { mapSpecialFolders } from '../backend/special-folders.js';
import { isFolderAllowed } from '../security/policy.js';
import { toolResult } from './result.js';
import { accountArg, accountIdOf } from './shared.js';
import type { ToolDefinition } from './index.js';

const inputSchema = { account: accountArg };

export const accountStatusTool: ToolDefinition = {
  name: 'account_status',
  permission: 'read',
  title: 'Check an account connection',
  description:
    'Connect to the mailbox and report whether it works: server capabilities, number of folders and which ' +
    'folders were detected as Drafts, Sent, Trash, Junk and Archive. If the connection fails, the result ' +
    '(not an error) contains `connected: false` with the error category and a hint for the user. ' +
    'Returns no secrets.',
  inputSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  async handler(args: z.infer<z.ZodObject<typeof inputSchema>>, ctx) {
    const accountId = accountIdOf(args, ctx);
    const account = ctx.account(accountId);
    const base = {
      account: accountId,
      email: account.email,
      permissions: account.permissions,
      insecureTls: account.insecureTls,
    };
    try {
      const backend = await ctx.getBackend(accountId);
      const [capabilities, folders] = await Promise.all([backend.capabilities(), backend.listFolders()]);
      const special = mapSpecialFolders(folders);
      const visibleSpecial = Object.fromEntries(
        Object.entries(special).filter(([, path]) => isFolderAllowed(account, path)),
      );
      return toolResult({
        ...base,
        connected: true,
        capabilities,
        folderCount: folders.filter((f) => isFolderAllowed(account, f.path)).length,
        specialFolders: visibleSpecial,
      });
    } catch (err) {
      const e = classifyError(err);
      const hint = e.hint ?? t(`error.${e.category}`, 'en');
      return toolResult({
        ...base,
        connected: false,
        error: {
          category: e.category,
          message: e.message.slice(0, 500),
          ...(hint ? { hint } : {}),
        },
      });
    }
  },
};
