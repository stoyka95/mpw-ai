import { z } from 'zod';
import { mapSpecialFolders } from '../backend/special-folders.js';
import { buildRfc822 } from '../backend/smtp.js';
import { MpwError } from '../errors.js';
import { encodeMessageId } from '../ids.js';
import { assertFolderAllowed, checkRecipients } from '../security/policy.js';
import { toolResult } from './result.js';
import { accountArg, accountIdOf } from './shared.js';
import { composeFields } from './compose.js';
import type { ToolDefinition } from './index.js';

const inputSchema = { account: accountArg, ...composeFields };

export const createDraftTool: ToolDefinition = {
  name: 'create_draft',
  permission: 'draft',
  title: 'Create a draft',
  description:
    "Save a plain-text e-mail as a DRAFT in the account's Drafts folder so the user can review, edit and send " +
    'it from their own mail app. This tool never sends anything. The sender is always the account address. ' +
    'To reply, set `inReplyTo` to the Message-ID header of the original (from get_message headers.messageId).',
  inputSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  async handler(args: z.infer<z.ZodObject<typeof inputSchema>>, ctx) {
    const accountId = accountIdOf(args, ctx);
    const account = ctx.account(accountId);
    const cc = args.cc ?? [];
    checkRecipients(args.to, cc, ctx.config.limits, account.allowedRecipientDomains);

    const backend = await ctx.getBackend(accountId);
    const folders = await backend.listFolders();
    const drafts = mapSpecialFolders(folders).drafts;
    if (drafts === undefined) {
      throw new MpwError('not_found', 'No Drafts folder was found in this mailbox.', {
        hint: 'Create a folder named "Drafts" (or mark one with the \\Drafts attribute) in the webmail and try again.',
      });
    }
    assertFolderAllowed(account, drafts);

    const raw = await buildRfc822(
      {
        from: account.email,
        to: args.to,
        cc,
        subject: args.subject,
        text: args.body,
        ...(args.inReplyTo !== undefined ? { inReplyTo: args.inReplyTo, references: [args.inReplyTo] } : {}),
      },
      // Lets the user (and mail rules) tell AI-written drafts from their own.
      { extraHeaders: { 'X-MPW-Draft': 'created-by-ai-assistant' } },
    );
    const appended = await backend.append(drafts, raw, ['\\Draft', '\\Seen']);

    let draftId: string | null = null;
    if (appended.uid !== undefined) {
      try {
        const status = await backend.folderStatus(drafts);
        draftId = encodeMessageId({
          account: accountId,
          folder: drafts,
          uidValidity: status.uidValidity,
          uid: appended.uid,
        });
      } catch {
        // The draft is saved; the id is only a convenience.
      }
    }
    return toolResult({ draftId, folder: drafts });
  },
};
