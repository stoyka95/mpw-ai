import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { emptyContext } from '../src/serve.js';
import { toolError, toolResult, createServer } from '../src/server.js';
import { MpwError } from '../src/errors.js';
import { DEFAULT_LIMITS, type AccountConfig } from '../src/config/schema.js';
import type { ToolContext } from '../src/context.js';
import type { ToolDefinition } from '../src/tools/index.js';
import { readVersion } from '../src/version.js';

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

async function connect(ctx: ToolContext, tools?: ToolDefinition[]): Promise<Client> {
  const server = createServer(ctx, tools ? { tools } : {});
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  closers.push(async () => {
    await client.close();
    await server.close();
  });
  return client;
}

function account(permissions: AccountConfig['permissions']): AccountConfig {
  return {
    email: 'user@example.test',
    auth: { passwordEnv: 'MPW_PASSWORD' },
    permissions,
    folders: { allow: ['*'], deny: [] },
    insecureTls: false,
  };
}

function ctxWith(accounts: Record<string, AccountConfig>, audit: unknown[] = []): ToolContext {
  const base = emptyContext();
  return {
    ...base,
    config: { accounts, limits: { ...DEFAULT_LIMITS }, source: 'env' },
    account: (id) => {
      const a = accounts[id];
      if (!a) throw new MpwError('not_found', `Unknown account "${id}".`);
      return a;
    },
    defaultAccountId: () => Object.keys(accounts)[0]!,
    audit: { write: (e) => void audit.push(e) },
  };
}

const echoTool = (name: string, permission: ToolDefinition['permission']): ToolDefinition => ({
  name,
  permission,
  title: name,
  description: `${name} test tool`,
  inputSchema: { account: z.string().optional(), text: z.string().optional() },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  handler: async (args) => toolResult({ echo: args.text ?? null }),
});

describe('createServer (no tools)', () => {
  it('answers initialize and lists zero tools', async () => {
    const client = await connect(emptyContext());
    expect(client.getServerVersion()).toMatchObject({ name: 'mpw-ai', version: readVersion() });
    expect(client.getServerCapabilities()?.tools).toBeDefined();
    expect((await client.listTools()).tools).toEqual([]);
  });
});

describe('permission gating', () => {
  const tools = [echoTool('read_one', 'read'), echoTool('send_one', 'send')];

  it('registers only the tools some account permits', async () => {
    const client = await connect(ctxWith({ a: account(['read']) }), tools);
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['read_one']);
  });

  it('registers a tool when any account has the permission, but denies the other account', async () => {
    const audit: unknown[] = [];
    const client = await connect(
      ctxWith({ ro: account(['read']), rw: account(['read', 'send']) }, audit),
      tools,
    );
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(['read_one', 'send_one']);

    const denied = await client.callTool({ name: 'send_one', arguments: { account: 'ro' } });
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(denied.content)).toContain('permission_denied');

    const ok = await client.callTool({ name: 'send_one', arguments: { account: 'rw', text: 'hi' } });
    expect(ok.isError).toBeFalsy();
    expect(audit).toMatchObject([
      { tool: 'send_one', account: 'ro', result: 'denied', errorCategory: 'permission_denied' },
      { tool: 'send_one', account: 'rw', result: 'ok' },
    ]);
  });

  it('turns rate limiter and unknown-account errors into isError results', async () => {
    const ctx = ctxWith({ a: account(['read']) });
    ctx.rateLimiter = {
      check: () => {
        throw new MpwError('rate_limited', 'slow down');
      },
    };
    const client = await connect(ctx, tools);
    const limited = await client.callTool({ name: 'read_one', arguments: {} });
    expect(limited.isError).toBe(true);
    expect(JSON.stringify(limited.content)).toContain('rate_limited');
    const unknown = await client.callTool({ name: 'read_one', arguments: { account: 'zzz' } });
    expect(JSON.stringify(unknown.content)).toContain('not_found');
  });
});

describe('toolResult / toolError', () => {
  it('toolResult puts compact JSON first and extra text after', () => {
    const r = toolResult({ a: 1 }, ['body']);
    expect(r.content).toEqual([
      { type: 'text', text: '{"a":1}' },
      { type: 'text', text: 'body' },
    ]);
    expect(r.isError).toBeUndefined();
  });

  it('toolError formats category, message and hint', () => {
    const r = toolError(
      new MpwError('folder_denied', 'Folder "Secret" is not allowed.', { hint: 'Pick another.' }),
    );
    expect(r.isError).toBe(true);
    expect(r.content).toEqual([
      { type: 'text', text: 'folder_denied: Folder "Secret" is not allowed. Pick another.' },
    ]);
  });

  it('toolError classifies foreign errors and adds a default hint', () => {
    const r = toolError(Object.assign(new Error('x'), { code: 'ECONNREFUSED' }));
    const text = (r.content[0] as { text: string }).text;
    expect(text.startsWith('connection_refused: ')).toBe(true);
    expect(text).toContain('refused');
  });
});
