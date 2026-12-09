import { z } from 'zod';
import type { AccountConfig } from '../config/schema.js';
import type { Address, MailBackend, RawMessage } from '../backend/types.js';
import type { ToolContext } from '../context.js';
import { MpwError } from '../errors.js';
import { decodeMessageId, type MessageRef } from '../ids.js';
import { resolveSpecialFolders, type SpecialResolution } from '../backend/special-resolve.js';
import { assertFolderAllowed, isFolderAllowed } from '../security/policy.js';
import { registrableDomain } from '../security/assess.js';
import { sanitizeHeaderText } from '../security/pipeline.js';
import { stripInvisible } from '../security/sanitize.js';

/** Max source bytes fetched for a single message (Plan §9). */
export const MAX_SOURCE_BYTES = 5 * 1024 * 1024;
/** Max ids of a bulk operation. */
export const MAX_BULK_IDS = 50;

export const accountArg = z
  .string()
  .min(1)
  .max(100)
  .optional()
  .describe('Account id from list_accounts. Optional: defaults to the first configured account.');

export const messageIdArg = z
  .string()
  .min(1)
  .max(2000)
  .describe('Message id returned by search_messages (opaque; do not construct or edit it).');

export const messageIdsArg = z
  .array(z.string().min(1).max(2000))
  .min(1)
  .max(MAX_BULK_IDS)
  .describe(`1 to ${MAX_BULK_IDS} message ids from search_messages. All must belong to the same account.`);

/** One-line, invisible-character-free, length-limited header text (header values are attacker controlled). */
export function cleanHeader(value: string | undefined, max: number): string {
  const text = stripInvisible(value ?? '')
    .text.replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * Header text from an outside party, made safe for the model: invisible characters removed, one line,
 * length-capped. Injection-like findings are added to `signals` so the tool can report them per item.
 */
export function headerText(value: string | undefined, max: number, signals?: Set<string>): string {
  const r = sanitizeHeaderText(value ?? '', max);
  if (signals) for (const s of r.signals) signals.add(s);
  return r.text;
}

/**
 * `Name <address>`. Angle brackets and quotes are removed from the display name (and angle brackets /
 * whitespace from the address) so a name such as `CEO <ceo@bank.com>` cannot fake a second address.
 */
export function formatAddress(a: Address, signals?: Set<string>): string {
  const address = headerText(a.address, 254, signals).replace(/[<>"\s]/g, '');
  const name = headerText(a.name, 100, signals).replace(/[<>"]/g, '').replace(/\s+/g, ' ').trim();
  return name && name !== address ? `${name} <${address}>` : address;
}

/** List of signals, or undefined when there are none (so the key can be omitted). */
export function signalList(signals: Set<string>): string[] | undefined {
  return signals.size > 0 ? [...signals] : undefined;
}

/**
 * Authentication-Results authserv-ids the account trusts: the registrable domain of the resolved IMAP host
 * plus the ones configured by the user. Without a match the message's SPF/DKIM/DMARC are not trusted.
 */
export function trustedAuthservIdsFor(ctx: ToolContext, accountId: string): string[] {
  const ids: string[] = [];
  const host = ctx.endpointHost?.(accountId);
  if (host) {
    const domain = registrableDomain(host);
    if (domain) ids.push(domain);
  }
  for (const id of ctx.account(accountId).trustedAuthservIds ?? []) ids.push(id);
  return ids;
}

/** `\Seen` check that is case-insensitive like IMAP flags. */
export function hasFlag(flags: string[], flag: string): boolean {
  const wanted = flag.toLowerCase();
  return flags.some((f) => f.toLowerCase() === wanted);
}

export function staleIdError(): MpwError {
  return new MpwError('stale_id', 'This message id is stale (folder UIDVALIDITY changed). Search again.', {
    hint: 'Run search_messages again to get fresh ids.',
  });
}

export function accountIdOf(args: { account?: string | undefined }, ctx: ToolContext): string {
  return args.account !== undefined && args.account !== '' ? args.account : ctx.defaultAccountId();
}

/** Decodes ids and makes sure they all belong to `accountId` (the account whose permission was checked). */
export function decodeRefs(ids: string[], accountId: string): MessageRef[] {
  const refs = ids.map((id) => decodeMessageId(id));
  for (const ref of refs) {
    if (ref.account !== accountId) {
      throw new MpwError('invalid_id', 'The message ids do not belong to the requested account.');
    }
  }
  return refs;
}

export interface FolderGroup {
  folder: string;
  uidValidity: number;
  uids: number[];
}

/**
 * Validates refs against the folder policy and the current UIDVALIDITY of each folder, and groups them by
 * folder (unique UIDs, id order). Nothing is mutated here, so a bad id aborts a bulk call before any change.
 */
export async function prepareGroups(
  backend: MailBackend,
  account: AccountConfig,
  refs: MessageRef[],
): Promise<FolderGroup[]> {
  const byFolder = new Map<string, MessageRef[]>();
  for (const ref of refs) {
    assertFolderAllowed(account, ref.folder);
    const list = byFolder.get(ref.folder);
    if (list) list.push(ref);
    else byFolder.set(ref.folder, [ref]);
  }
  const groups: FolderGroup[] = [];
  for (const [folder, list] of byFolder) {
    const status = await backend.folderStatus(folder);
    if (list.some((r) => r.uidValidity !== status.uidValidity)) throw staleIdError();
    const uids = [...new Set(list.map((r) => r.uid))];
    groups.push({ folder, uidValidity: status.uidValidity, uids });
  }
  return groups;
}

/** Decodes one id, enforces the folder policy and the UIDVALIDITY check, then fetches the source (<= 5 MB). */
export async function loadMessageSource(
  ctx: ToolContext,
  id: string,
): Promise<{ ref: MessageRef; raw: RawMessage }> {
  const ref = decodeMessageId(id);
  const account = ctx.account(ref.account);
  assertFolderAllowed(account, ref.folder);
  const backend = await ctx.getBackend(ref.account);
  const status = await backend.folderStatus(ref.folder);
  if (status.uidValidity !== ref.uidValidity) throw staleIdError();
  const raw = await backend.fetchSource(ref.folder, ref.uid, MAX_SOURCE_BYTES);
  if (raw.uidValidity !== ref.uidValidity) throw staleIdError();
  return { ref, raw };
}

/** Decodes bulk ids; they must all belong to one account (the wrapper already checked its permission). */
export function resolveBulkRefs(ids: string[]): { accountId: string; refs: MessageRef[] } {
  const refs = ids.map((id) => decodeMessageId(id));
  const first = refs[0];
  if (!first) throw new MpwError('invalid_id', 'At least one message id is required.');
  return { accountId: first.account, refs: decodeRefs(ids, first.account) };
}

/**
 * Active special folders of the account: the per-server-lifetime cache of the context when it has one, else a
 * fresh resolution against `backend` (test stubs).
 */
export async function specialFoldersOf(
  ctx: ToolContext,
  accountId: string,
  backend: MailBackend,
): Promise<SpecialResolution> {
  if (ctx.specialFolders) return ctx.specialFolders(accountId);
  const account = ctx.account(accountId);
  return resolveSpecialFolders(backend, await backend.listFolders(), account.folders.special ?? {}, {
    isAllowed: (path) => isFolderAllowed(account, path),
  });
}
