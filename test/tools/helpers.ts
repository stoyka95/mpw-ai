import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { FakeBackend, type FakeFolder } from '../../src/backend/fake.js';
import { DEFAULT_LIMITS, type AccountConfig, type Limits, type Permission } from '../../src/config/schema.js';
import { buildContext, type ToolContext } from '../../src/context.js';
import type { AuditLog } from '../../src/audit.js';

export const fixture = (name: string): string =>
  readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');

export const UID_VALIDITY = 111;

export const MSG = {
  plain: 1,
  injection: 2,
  attachment: 3,
  czech: 4,
} as const;

export function mailFolders(): FakeFolder[] {
  return [
    {
      path: 'INBOX',
      uidValidity: UID_VALIDITY,
      messages: [
        { uid: MSG.plain, raw: fixture('mail/plain.eml'), flags: [] },
        { uid: MSG.injection, raw: fixture('security/hidden-injection.eml'), flags: [] },
        { uid: MSG.attachment, raw: fixture('mail/attachment.eml'), flags: ['\\Seen'] },
        { uid: MSG.czech, raw: fixture('mail/diacritics.eml'), flags: ['\\Flagged'] },
      ],
    },
    { path: 'Drafts', specialUse: '\\Drafts', uidValidity: 222, messages: [] },
    { path: 'Sent', specialUse: '\\Sent', uidValidity: 333, messages: [] },
    { path: 'Trash', specialUse: '\\Trash', uidValidity: 444, messages: [] },
    { path: 'Archive', specialUse: '\\Archive', uidValidity: 555, messages: [] },
    {
      path: 'Secret',
      uidValidity: 666,
      messages: [{ uid: 1, raw: fixture('mail/plain.eml'), flags: [] }],
    },
  ];
}

export function makeAccount(
  permissions: Permission[] = ['read'],
  extra: Partial<AccountConfig> = {},
): AccountConfig {
  return {
    email: 'user@example.test',
    auth: { passwordEnv: 'MPW_PASSWORD' },
    permissions: [...new Set<Permission>(['read', ...permissions])],
    folders: { allow: ['*'], deny: [] },
    insecureTls: false,
    ...extra,
  };
}

export interface TestEnv {
  ctx: ToolContext;
  backend: FakeBackend;
  /** Backends per account id (multi-account setups). */
  backends: Map<string, FakeBackend>;
  audit: AuditLog;
  outboxDir: string;
  /** Outbox entries currently on disk. */
  outboxEntries(): { id: string; status: string; to: string[]; subject: string }[];
  cleanup(): void;
}

export interface TestEnvOptions {
  accounts?: Record<string, AccountConfig>;
  permissions?: Permission[];
  folders?: AccountConfig['folders'];
  limits?: Partial<Limits>;
  folderSet?: FakeFolder[];
  capabilities?: string[];
  /** IMAP host per account id (what the real factory would have resolved). */
  endpointHosts?: Record<string, string>;
}

/** A real buildContext() over FakeBackends, a temp outbox directory and an in-memory audit log. */
export async function makeEnv(opts: TestEnvOptions = {}): Promise<TestEnv> {
  const accounts = opts.accounts ?? {
    main: makeAccount(opts.permissions ?? ['read'], opts.folders ? { folders: opts.folders } : {}),
  };
  const outboxDir = mkdtempSync(join(tmpdir(), 'mpw-outbox-'));
  const backends = new Map<string, FakeBackend>();
  const ctx = await buildContext({
    config: { accounts, limits: { ...DEFAULT_LIMITS, ...opts.limits }, source: 'env' },
    backendFactory: async (id) => {
      const b = new FakeBackend({
        accountId: id,
        folders: opts.folderSet ?? mailFolders(),
        ...(opts.capabilities ? { capabilities: opts.capabilities } : {}),
      });
      backends.set(id, b);
      return b;
    },
    outboxDir,
    auditPath: null,
    ...(opts.endpointHosts ? { endpointHosts: opts.endpointHosts } : {}),
  });
  const first = Object.keys(accounts)[0]!;
  await ctx.getBackend(first); // make `backend` available synchronously
  return {
    ctx,
    get backend() {
      return backends.get(first)!;
    },
    backends,
    audit: ctx.audit as AuditLog,
    outboxDir,
    outboxEntries: () =>
      readdirSync(outboxDir)
        .filter((f) => f.endsWith('.json'))
        .map((f) => JSON.parse(readFileSync(join(outboxDir, f), 'utf8')) as never),
    cleanup: () => rmSync(outboxDir, { recursive: true, force: true }),
  };
}

export function textOf(result: CallToolResult, index = 0): string {
  const item = result.content[index];
  if (!item || item.type !== 'text') throw new Error(`no text content at ${index}`);
  return item.text;
}

export function jsonOf<T = Record<string, unknown>>(result: CallToolResult): T {
  return JSON.parse(textOf(result, 0)) as T;
}

/** Calls of a given backend method (the recorded `calls`). */
export function callsOf(backend: FakeBackend, method: string): { method: string; args: unknown[] }[] {
  return backend.calls.filter((c) => c.method === method);
}

import { encodeMessageId } from '../../src/ids.js';

export function idOf(uid: number, folder = 'INBOX', uidValidity = UID_VALIDITY, account = 'main'): string {
  return encodeMessageId({ account, folder, uidValidity, uid });
}
