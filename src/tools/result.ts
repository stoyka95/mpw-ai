import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { classifyError } from '../errors.js';
import { t } from '../i18n.js';

/** Compact JSON as content[0]; optional extra text items (e.g. a fenced body) follow. */
export function toolResult(data: unknown, extraText?: string[]): CallToolResult {
  const content: CallToolResult['content'] = [{ type: 'text', text: JSON.stringify(data) }];
  for (const text of extraText ?? []) content.push({ type: 'text', text });
  return { content };
}

/** `isError` result: `<category>: <message> <hint>`. Never leaks stack traces. */
export function toolError(err: unknown): CallToolResult {
  const e = classifyError(err);
  const hint = e.hint ?? t(`error.${e.category}`, 'en');
  const text = e.message.includes(hint)
    ? `${e.category}: ${e.message}`
    : `${e.category}: ${e.message} ${hint}`;
  return { isError: true, content: [{ type: 'text', text }] };
}

/** Facts for the audit log that only the handler knows (never bodies or addresses). */
export interface AuditExtras {
  outboxId?: string;
}

const extras = new WeakMap<object, AuditExtras>();

/** Attaches audit-only data to a result without adding keys to the MCP response. */
export function withAuditExtras(result: CallToolResult, data: AuditExtras): CallToolResult {
  extras.set(result, data);
  return result;
}

export function auditExtrasOf(result: CallToolResult): AuditExtras {
  return extras.get(result) ?? {};
}
