import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createServer } from '../../src/server.js';
import { toolResult } from '../../src/tools/result.js';
import type { ToolDefinition } from '../../src/tools/index.js';
import { idOf, makeAccount, makeEnv, type TestEnv } from './helpers.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const probe: ToolDefinition = {
  name: 'probe',
  permission: 'organize',
  title: 'probe',
  description: 'test tool',
  inputSchema: { account: z.string().optional(), ids: z.array(z.string()).optional() },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  handler: async () => toolResult({ ran: true }),
};

async function setup(): Promise<{ client: Client; env: TestEnv }> {
  const env = await makeEnv({
    accounts: { a: makeAccount(['organize']), b: makeAccount(), c: makeAccount(['organize']) },
  });
  const server = createServer(env.ctx, { tools: [probe] });
  const client = new Client({ name: 'c', version: '0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  cleanups.push(async () => {
    await client.close();
    await server.close();
    env.cleanup();
  });
  return { client, env };
}

const text = (r: unknown): string => (r as { content: { text: string }[] }).content[0]!.text;

describe('server wrapper account resolution', () => {
  it('derives the account from the ids and checks the permission of THAT account', async () => {
    const { client } = await setup();
    const ok = await client.callTool({ name: 'probe', arguments: { ids: [idOf(1, 'INBOX', 111, 'a')] } });
    expect(ok.isError).toBeFalsy();
    const denied = await client.callTool({ name: 'probe', arguments: { ids: [idOf(1, 'INBOX', 111, 'b')] } });
    expect(denied.isError).toBe(true);
    expect(text(denied)).toMatch(/^permission_denied:/);
  });

  it("rejects ids that contradict the explicit account (cannot borrow another account's permission)", async () => {
    const { client } = await setup();
    // Ids of read-only account b, but claiming account a (which has organize).
    const r = await client.callTool({
      name: 'probe',
      arguments: { account: 'a', ids: [idOf(1, 'INBOX', 111, 'b')] },
    });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/^invalid_id:/);
  });

  it('rejects ids from several accounts and malformed ids', async () => {
    const { client } = await setup();
    const mixed = await client.callTool({
      name: 'probe',
      arguments: { ids: [idOf(1, 'INBOX', 111, 'a'), idOf(1, 'INBOX', 111, 'c')] },
    });
    expect(text(mixed)).toMatch(/^invalid_id:/);
    const bad = await client.callTool({ name: 'probe', arguments: { ids: ['m1.@@@'] } });
    expect(text(bad)).toMatch(/^invalid_id:/);
  });

  it('applies the rate limiter per target account', async () => {
    const env = await makeEnv({
      accounts: { a: makeAccount(['organize']), c: makeAccount(['organize']) },
      limits: { toolCallsPerMinute: 1 },
    });
    cleanups.push(() => env.cleanup());
    const server = createServer(env.ctx, { tools: [probe] });
    const client = new Client({ name: 'c', version: '0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    cleanups.push(async () => {
      await client.close();
      await server.close();
    });
    expect((await client.callTool({ name: 'probe', arguments: { account: 'a' } })).isError).toBeFalsy();
    expect(text(await client.callTool({ name: 'probe', arguments: { account: 'a' } }))).toMatch(
      /^rate_limited:/,
    );
    expect((await client.callTool({ name: 'probe', arguments: { account: 'c' } })).isError).toBeFalsy();
  });
});
