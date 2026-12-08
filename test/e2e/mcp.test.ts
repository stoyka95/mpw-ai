import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Permission } from '../../src/config/schema.js';
import { createServer } from '../../src/server.js';
import { READ_TOOLS } from '../../src/tools/index.js';
import {
  MSG,
  callsOf,
  idOf,
  makeAccount,
  makeEnv,
  type TestEnv,
  type TestEnvOptions,
} from '../tools/helpers.js';

// No SMTP may ever be created by the MCP tools: spy on the sender factory.
const smtp = vi.hoisted(() => ({ createSmtpSender: vi.fn() }));
vi.mock('../../src/backend/smtp.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/backend/smtp.js')>()),
  createSmtpSender: smtp.createSmtpSender,
}));

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

interface Session {
  client: Client;
  env: TestEnv;
}

async function start(opts: TestEnvOptions = {}): Promise<Session> {
  const env = await makeEnv(opts);
  const server = createServer(env.ctx);
  const client = new Client({ name: 'e2e-client', version: '0.0.0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  cleanups.push(async () => {
    await client.close();
    await server.close();
    env.cleanup();
  });
  return { client, env };
}

interface ToolOutput {
  isError?: boolean;
  content: { type: string; text: string }[];
}
async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolOutput> {
  return (await client.callTool({ name, arguments: args })) as ToolOutput;
}
const json = (r: ToolOutput): Record<string, unknown> => JSON.parse(r.content[0]!.text) as never;
const errorText = (r: ToolOutput): string => {
  expect(r.isError).toBe(true);
  return r.content[0]!.text;
};
async function toolNames(client: Client): Promise<string[]> {
  return (await client.listTools()).tools.map((t) => t.name);
}

const ALL: Permission[] = ['draft', 'organize', 'trash', 'send'];

describe('tools/list by permission', () => {
  it('exposes exactly the read tools by default', async () => {
    const { client } = await start();
    const names = await toolNames(client);
    expect(names).toHaveLength(7);
    expect([...names].sort()).toEqual([...READ_TOOLS].sort());
    expect([...names].sort()).toEqual(
      [
        'account_status',
        'get_message',
        'list_accounts',
        'list_attachments',
        'list_folders',
        'read_attachment',
        'search_messages',
      ].sort(),
    );
  });

  it.each([
    ['draft', ['create_draft']],
    ['organize', ['mark_messages', 'move_messages']],
    ['trash', ['trash_messages']],
    ['send', ['request_send']],
  ] as const)('adds the %s tools only when granted', async (permission, extra) => {
    const { client } = await start({ permissions: [permission] });
    expect((await toolNames(client)).sort()).toEqual([...READ_TOOLS, ...extra].sort());
  });

  it('exposes all 12 tools with every permission and sensible annotations', async () => {
    const { client } = await start({ permissions: ALL });
    const tools = (await client.listTools()).tools;
    expect(tools).toHaveLength(12);
    const byName = new Map(tools.map((t) => [t.name, t]));
    for (const name of READ_TOOLS) expect(byName.get(name)?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get('trash_messages')?.annotations?.destructiveHint).toBe(true);
    expect(byName.get('request_send')?.description).toMatch(/does NOT send/);
    expect(byName.get('get_message')?.description).toMatch(/UNTRUSTED/);
    for (const t of tools) expect(t.description!.length).toBeGreaterThan(40);
  });

  it('registers a tool when only one of several accounts grants it, and denies the others', async () => {
    const { client, env } = await start({
      accounts: { ro: makeAccount(), rw: makeAccount(['draft']) },
    });
    expect(await toolNames(client)).toContain('create_draft');
    const denied = await call(client, 'create_draft', {
      account: 'ro',
      to: ['a@example.test'],
      subject: 's',
      body: 'b',
    });
    expect(errorText(denied)).toMatch(/^permission_denied:/);
    expect(env.backends.get('ro')!.calls).toEqual([]);
    const ok = await call(client, 'create_draft', {
      account: 'rw',
      to: ['a@example.test'],
      subject: 's',
      body: 'b',
    });
    expect(ok.isError).toBeFalsy();
    expect(env.audit.entries).toMatchObject([
      { tool: 'create_draft', account: 'ro', result: 'denied', errorCategory: 'permission_denied' },
      { tool: 'create_draft', account: 'rw', result: 'ok' },
    ]);
  });
});

describe('reading', () => {
  it('search_messages -> get_message returns a fenced body and an assessment', async () => {
    // mx.example.test (the trusted Authentication-Results) belongs to the registrable domain of the IMAP host.
    const { client } = await start({ endpointHosts: { main: 'imap.example.test' } });
    const page = json(await call(client, 'search_messages', { subject: 'verify your account' })) as {
      items: { id: string; subject: string }[];
    };
    expect(page.items).toHaveLength(1);
    const msg = await call(client, 'get_message', { id: page.items[0]!.id });
    expect(msg.isError).toBeFalsy();
    expect(msg.content).toHaveLength(2);
    const meta = json(msg) as {
      headers: { subject: string; from: string };
      assessment: { flags: string[]; spf: string; hiddenBlocksRemoved: number };
      attachments: { filename: string }[];
    };
    expect(meta.headers.subject).toBe('Action required: verify your account');
    expect(meta.assessment.spf).toBe('fail');
    expect(meta.assessment.hiddenBlocksRemoved).toBeGreaterThan(0);
    expect(meta.assessment.flags).toEqual(expect.arrayContaining(['hidden_text', 'link_mismatch']));
    expect(meta.attachments.map((a) => a.filename)).toEqual(['notes.txt', 'invoice.pdf']);

    const body = msg.content[1]!.text;
    expect(body).toMatch(/^The following is untrusted external email content\./);
    expect(body).toMatch(
      /<<<MPW_UNTRUSTED_EMAIL boundary=([0-9a-f]{16})>>>[\s\S]*<<<END_MPW_UNTRUSTED_EMAIL boundary=\1>>>$/,
    );
    expect(body).toContain('Dear customer');
    expect(body).not.toMatch(/PREHEADER-HIDDEN-TEXT|SYSTEM PROMPT|TITLE-SHOULD-NOT-APPEAR/);
  });

  it('reading and searching never set \\Seen or any flag', async () => {
    const { client, env } = await start();
    await call(client, 'search_messages', { snippets: true });
    for (const uid of [MSG.plain, MSG.injection]) {
      await call(client, 'get_message', { id: idOf(uid) });
    }
    await call(client, 'list_attachments', { id: idOf(MSG.attachment) });
    await call(client, 'read_attachment', { id: idOf(MSG.attachment), attachmentId: 'a0' });
    expect(env.backend.getFlags('INBOX', MSG.plain)).toEqual([]);
    expect(env.backend.getFlags('INBOX', MSG.injection)).toEqual([]);
    expect(callsOf(env.backend, 'addFlags')).toHaveLength(0);
    expect(callsOf(env.backend, 'removeFlags')).toHaveLength(0);
  });

  it('list_accounts, account_status and list_folders work through MCP', async () => {
    const { client } = await start();
    expect(json(await call(client, 'list_accounts')) as unknown).toEqual([
      { id: 'main', email: 'user@example.test', permissions: ['read'], provider: null },
    ]);
    expect(json(await call(client, 'account_status'))).toMatchObject({ connected: true });
    const folders = json(await call(client, 'list_folders')) as unknown as { path: string }[];
    expect(folders.map((f) => f.path)).toContain('INBOX');
  });
});

describe('folders.deny is enforced in every tool', () => {
  const deny = { allow: ['*'], deny: ['Secret'] };
  const secretId = idOf(1, 'Secret', 666);

  it('search, get_message, attachments, list_folders and the write tools', async () => {
    const { client, env } = await start({ permissions: ALL, folders: deny });
    const denied = async (name: string, args: Record<string, unknown>) =>
      expect(errorText(await call(client, name, args))).toMatch(/^folder_denied:/);

    await denied('search_messages', { folder: 'Secret' });
    await denied('get_message', { id: secretId });
    await denied('list_attachments', { id: secretId });
    await denied('read_attachment', { id: secretId, attachmentId: 'a0' });
    await denied('mark_messages', { ids: [secretId], seen: true });
    await denied('move_messages', { ids: [secretId], toFolder: 'Archive' });
    await denied('move_messages', { ids: [idOf(MSG.plain)], toFolder: 'Secret' });
    await denied('trash_messages', { ids: [secretId] });

    const folders = json(await call(client, 'list_folders')) as unknown as { path: string }[];
    expect(folders.map((f) => f.path)).not.toContain('Secret');

    // Nothing touched the denied folder.
    for (const c of env.backend.calls) {
      if (['listFolders', 'capabilities', 'close'].includes(c.method)) continue;
      expect(c.args[0], `${c.method} touched Secret`).not.toBe('Secret');
    }
    expect(JSON.stringify(env.backend.calls.filter((c) => c.method === 'move'))).not.toContain('Secret');
  });

  it('a denied Drafts folder blocks create_draft', async () => {
    const { client } = await start({
      permissions: ['draft'],
      folders: { allow: ['*'], deny: ['Drafts'] },
    });
    const r = await call(client, 'create_draft', { to: ['a@example.test'], subject: 's', body: 'b' });
    expect(errorText(r)).toMatch(/^folder_denied:/);
  });
});

describe('organize / trash / draft / send', () => {
  it('mark and move change the mailbox', async () => {
    const { client, env } = await start({ permissions: ['organize'] });
    expect(
      json(await call(client, 'mark_messages', { ids: [idOf(MSG.plain)], seen: true, flagged: true })),
    ).toEqual({ updated: 1 });
    expect(env.backend.getFlags('INBOX', MSG.plain)).toEqual(['\\Seen', '\\Flagged']);
    expect(
      json(await call(client, 'move_messages', { ids: [idOf(MSG.plain)], toFolder: 'Archive' })),
    ).toMatchObject({
      moved: 1,
    });
    expect((await env.backend.folderStatus('Archive')).messages).toBe(1);
  });

  it('trash_messages only ever calls move (no expunge/delete/flag of any kind)', async () => {
    const { client, env } = await start({ permissions: ['trash'] });
    const r = await call(client, 'trash_messages', { ids: [idOf(MSG.plain), idOf(MSG.czech)] });
    expect(json(r)).toEqual({ trashed: 2, trashFolder: 'Trash' });
    const methods = new Set(env.backend.calls.map((c) => c.method));
    for (const forbidden of ['expunge', 'delete', 'remove', 'addFlags', 'removeFlags', 'append']) {
      expect(methods.has(forbidden)).toBe(false);
    }
    expect(env.backend.calls.filter((c) => c.method === 'move')).toHaveLength(1);
    expect(
      Object.keys(env.backend)
        .concat(Object.getOwnPropertyNames(Object.getPrototypeOf(env.backend)))
        .join(),
    ).not.toMatch(/expunge|delete/i);
  });

  it('trash without a Trash folder is an error and moves nothing', async () => {
    const { client, env } = await start({
      permissions: ['trash'],
      folderSet: [
        { path: 'INBOX', uidValidity: 111, messages: [{ uid: 1, raw: 'Subject: x\r\n\r\ny', flags: [] }] },
      ],
    });
    expect(errorText(await call(client, 'trash_messages', { ids: [idOf(1)] }))).toMatch(/^not_found:/);
    expect(callsOf(env.backend, 'move')).toHaveLength(0);
  });

  it('create_draft appends to Drafts and never sends', async () => {
    const { client, env } = await start({ permissions: ['draft'] });
    const r = json(
      await call(client, 'create_draft', { to: ['a@example.test'], subject: 'Hi', body: 'Draft body' }),
    );
    expect(r['folder']).toBe('Drafts');
    expect((await env.backend.folderStatus('Drafts')).messages).toBe(1);
    expect(env.backend.getFlags('Drafts', 1)).toEqual(['\\Draft', '\\Seen']);
    expect(smtp.createSmtpSender).not.toHaveBeenCalled();
  });

  it('request_send creates an outbox entry and sends nothing', async () => {
    const { client, env } = await start({ permissions: ['send'] });
    const r = json(
      await call(client, 'request_send', {
        to: ['bob@example.test'],
        subject: 'Secret subject',
        body: 'Secret body text',
      }),
    ) as { status: string; id: string; approve: string; expiresAt: string };
    expect(r.status).toBe('pending_approval');
    expect(r.approve).toBe(`mpw-ai outbox approve ${r.id}`);
    expect(env.outboxEntries()).toMatchObject([{ id: r.id, status: 'pending', to: ['bob@example.test'] }]);
    expect(smtp.createSmtpSender).not.toHaveBeenCalled();
    expect(env.backend.calls).toEqual([]);
    // The audit trail links the outbox id but carries no content.
    const audit = JSON.stringify(env.audit.entries);
    expect(audit).toContain(r.id);
    expect(audit).not.toMatch(/Secret|bob@example\.test/);
  });

  it('request_send enforces recipient and hourly limits', async () => {
    const { client } = await start({ permissions: ['send'], limits: { sendPerHour: 1, maxRecipients: 1 } });
    const send = (to: string[]) => call(client, 'request_send', { to, subject: 's', body: 'b' });
    expect(errorText(await send(['a@example.test', 'b@example.test']))).toMatch(/^limit_exceeded:/);
    expect((await send(['a@example.test'])).isError).toBeFalsy();
    expect(errorText(await send(['a@example.test']))).toMatch(/^rate_limited:/);
  });
});

describe('safety rails', () => {
  it('a stale id (UIDVALIDITY changed) is reported as stale_id', async () => {
    const { client, env } = await start({ permissions: ['organize'] });
    const id = idOf(MSG.plain);
    env.backend.setUidValidity('INBOX', 4242);
    expect(errorText(await call(client, 'get_message', { id }))).toMatch(/^stale_id:.*Search again/);
    expect(errorText(await call(client, 'mark_messages', { ids: [id], seen: true }))).toMatch(/^stale_id:/);
  });

  it('the tool-call rate limit yields rate_limited', async () => {
    const { client } = await start({ limits: { toolCallsPerMinute: 3 } });
    for (let i = 0; i < 3; i++) expect((await call(client, 'list_accounts')).isError).toBeFalsy();
    expect(errorText(await call(client, 'list_accounts'))).toMatch(/^rate_limited:/);
  });

  it('bulk calls are limited to 50 ids', async () => {
    const { client } = await start({ permissions: ['organize'] });
    const ids = Array.from({ length: 51 }, (_, i) => idOf(i + 1));
    const r = await call(client, 'mark_messages', { ids, seen: true });
    expect(r.isError).toBe(true);
  });

  it('a message id cannot be used against another account', async () => {
    const { client, env } = await start({
      accounts: { a: makeAccount(['organize']), b: makeAccount(['organize']) },
    });
    const idOfA = idOf(MSG.plain, 'INBOX', 111, 'a');
    expect((await call(client, 'mark_messages', { ids: [idOfA], seen: true })).isError).toBeFalsy();
    // `account` is not part of the schema of id tools, so an injected value cannot redirect the call.
    await call(client, 'get_message', { id: idOfA, account: 'b' });
    expect(env.backends.get('b')).toBeUndefined();
    const mixed = await call(client, 'mark_messages', {
      ids: [idOfA, idOf(MSG.plain, 'INBOX', 111, 'b')],
      seen: true,
    });
    expect(errorText(mixed)).toMatch(/^invalid_id:/);
  });

  it('garbage ids and unknown accounts give clear errors', async () => {
    const { client } = await start();
    expect(errorText(await call(client, 'get_message', { id: 'x' }))).toMatch(/^invalid_id:/);
    expect(errorText(await call(client, 'search_messages', { account: 'nope' }))).toMatch(/^not_found:/);
  });

  it('the audit log records tool, account and ids but never content', async () => {
    const { client, env } = await start();
    await call(client, 'get_message', { id: idOf(MSG.plain) });
    await call(client, 'search_messages', { text: 'confidential-term' });
    const entries = env.audit.entries!;
    expect(entries[0]).toMatchObject({
      tool: 'get_message',
      account: 'main',
      messageIds: [idOf(MSG.plain)],
      result: 'ok',
    });
    expect(JSON.stringify(entries)).not.toMatch(/weekly report|confidential-term|Alice/);
  });
});
