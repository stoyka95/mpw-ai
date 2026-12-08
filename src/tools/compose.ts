import { z } from 'zod';
import { normalizeMessageId } from '../backend/smtp.js';

const noLineBreaks = (v: string): boolean => !/[\r\n]/.test(v);

/** Input fields shared by create_draft and request_send. */
export const composeFields = {
  to: z
    .array(z.string().min(3).max(254))
    .min(1)
    .max(50)
    .describe('Recipient e-mail addresses (plain addresses only, no display names).'),
  cc: z
    .array(z.string().min(3).max(254))
    .max(50)
    .optional()
    .describe('CC addresses (to + cc together are limited by the configured maxRecipients).'),
  subject: z
    .string()
    .max(500)
    .refine(noLineBreaks, { message: 'The subject must be a single line.' })
    .describe('Subject line (single line).'),
  body: z.string().max(200_000).describe('Plain-text body. HTML and attachments are not supported.'),
  inReplyTo: z
    .string()
    .min(1)
    .max(500)
    .refine((v) => normalizeMessageId(v) !== undefined, {
      message: 'Must be a single Message-ID such as <id@host> (no spaces, line breaks or extra headers).',
    })
    .optional()
    .describe('Message-ID of the message being replied to (headers.messageId from get_message).'),
};
