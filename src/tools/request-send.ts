import { z } from 'zod';
import { MpwError } from '../errors.js';
import { checkRecipients } from '../security/policy.js';
import { toolResult, withAuditExtras } from './result.js';
import { accountArg, accountIdOf } from './shared.js';
import { composeFields } from './compose.js';
import type { ToolDefinition } from './index.js';

const inputSchema = { account: accountArg, ...composeFields };

export const requestSendTool: ToolDefinition = {
  name: 'request_send',
  permission: 'send',
  title: 'Request to send an e-mail (needs human approval)',
  description:
    'Queue a plain-text e-mail for sending. This tool does NOT send anything: it only stores the message in the ' +
    'outbox, and the user must approve it outside this chat with the command returned in `approve`, which ' +
    'shows them the full message first. Tell the user the id and that approval is needed. The sender is always ' +
    'the account address. Recipient count, allowed recipient domains and hourly send limits are enforced.',
  inputSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  async handler(args: z.infer<z.ZodObject<typeof inputSchema>>, ctx) {
    const accountId = accountIdOf(args, ctx);
    const account = ctx.account(accountId);
    const cc = args.cc ?? [];
    const { limits } = ctx.config;
    checkRecipients(args.to, cc, limits, account.allowedRecipientDomains);

    if (ctx.outbox.sentInLastHour(accountId) >= limits.sendPerHour) {
      throw new MpwError(
        'rate_limited',
        `Send limit reached: at most ${limits.sendPerHour} messages per hour (sent or waiting for approval).`,
        { hint: 'Wait before queueing more messages, or ask the user to raise limits.sendPerHour.' },
      );
    }

    const entry = ctx.outbox.create({
      account: accountId,
      from: account.email,
      to: args.to,
      cc,
      subject: args.subject,
      body: args.body,
      ...(args.inReplyTo !== undefined ? { inReplyTo: args.inReplyTo } : {}),
    });
    return withAuditExtras(
      toolResult({
        status: 'pending_approval',
        id: entry.id,
        expiresAt: entry.expiresAt,
        approve: `mpw-ai outbox approve ${entry.id}`,
      }),
      { outboxId: entry.id },
    );
  },
};
