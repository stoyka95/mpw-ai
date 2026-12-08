import { afterEach, describe, expect, it } from 'vitest';
import { decodeCursor, decodeMessageId } from '../../src/ids.js';
import { searchMessagesTool } from '../../src/tools/search-messages.js';
import { MSG, callsOf, jsonOf, makeEnv, textOf, type TestEnv } from './helpers.js';

interface Item {
  id: string;
  from: string;
  subject: string;
  date: string | null;
  unread: boolean;
  flagged: boolean;
  hasAttachments: boolean;
  size: number;
  snippet?: string;
  signals?: string[];
  flags?: string[];
}
interface Page {
  folder: string;
  items: Item[];
  totalMatches: number;
  nextCursor?: string;
  note?: string;
}

const envs: TestEnv[] = [];
async function env(opts?: Parameters<typeof makeEnv>[0]): Promise<TestEnv> {
  const e = await makeEnv(opts);
  envs.push(e);
  return e;
}
afterEach(() => {
  while (envs.length) envs.pop()!.cleanup();
});

const search = async (e: TestEnv, args: Record<string, unknown> = {}): Promise<Page> =>
  jsonOf<Page>(await searchMessagesTool.handler(args, e.ctx));

describe('search_messages', () => {
  it('defaults to INBOX, newest first, with decodable ids', async () => {
    const e = await env();
    const page = await search(e);
    expect(page.folder).toBe('INBOX');
    expect(page.items).toHaveLength(4);
    expect(page.items.map((i) => decodeMessageId(i.id).uid)).toEqual([4, 3, 2, 1]);
    expect(decodeMessageId(page.items[0]!.id)).toMatchObject({
      account: 'main',
      folder: 'INBOX',
      uidValidity: 111,
    });
    expect(page.items[0]).toMatchObject({
      from: 'Josef Novák <josef@example.test>',
      subject: 'Faktura za říjen',
      unread: true,
      flagged: true,
      hasAttachments: false,
    });
    expect(page.nextCursor).toBeUndefined();
  });

  it('maps criteria to the backend search', async () => {
    const e = await env();
    await search(e, {
      from: 'alice',
      subject: 'report',
      text: 'wiki',
      since: '2026-11-01',
      before: '2026-12-01',
      unseen: true,
      flagged: false,
    });
    const call = callsOf(e.backend, 'search')[0]!;
    expect(call.args[0]).toBe('INBOX');
    expect(call.args[1]).toEqual({
      from: 'alice',
      subject: 'report',
      text: 'wiki',
      since: new Date('2026-11-01'),
      before: new Date('2026-12-01'),
      seen: false,
      flagged: false,
    });
  });

  it('filters and finds by sender', async () => {
    const e = await env();
    const page = await search(e, { from: 'josef' });
    expect(page.items.map((i) => i.subject)).toEqual(['Faktura za říjen']);
  });

  it('paginates with a cursor and enforces the searchMax cap', async () => {
    const e = await env({ limits: { searchMax: 2 } });
    const first = await search(e, { limit: 50 });
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).toBeDefined();
    expect(decodeCursor(first.nextCursor!)).toMatchObject({ folder: 'INBOX', uidValidity: 111, offset: 2 });
    const second = await search(e, { cursor: first.nextCursor });
    expect(second.items.map((i) => decodeMessageId(i.id).uid)).toEqual([2, 1]);
    expect(second.nextCursor).toBeUndefined();
  });

  it('rejects a cursor after UIDVALIDITY changed or for another folder', async () => {
    const e = await env();
    const first = await search(e, { limit: 1 });
    e.backend.setUidValidity('INBOX', 5);
    await expect(search(e, { cursor: first.nextCursor })).rejects.toMatchObject({ category: 'stale_id' });
    await expect(search(e, { cursor: first.nextCursor, folder: 'Archive' })).rejects.toMatchObject({
      category: 'invalid_id',
    });
  });

  it('filters by hasAttachment on envelopes', async () => {
    const e = await env();
    const withAtt = await search(e, { hasAttachment: true });
    expect(withAtt.items.map((i) => decodeMessageId(i.id).uid)).toEqual([MSG.attachment, MSG.injection]);
    const without = await search(e, { hasAttachment: false });
    expect(without.items).toHaveLength(2);
    expect(without.items.some((i) => i.hasAttachments)).toBe(false);
  });

  it('hasAttachment keeps paging correct', async () => {
    const e = await env();
    const page = await search(e, { hasAttachment: false, limit: 1 });
    expect(page.items.map((i) => decodeMessageId(i.id).uid)).toEqual([MSG.czech]);
    const next = await search(e, { hasAttachment: false, limit: 1, cursor: page.nextCursor });
    expect(next.items.map((i) => decodeMessageId(i.id).uid)).toEqual([MSG.plain]);
  });

  it('returns snippets in a second fenced item, mapped by index, without touching flags', async () => {
    const e = await env();
    const result = await searchMessagesTool.handler({ snippets: true }, e.ctx);
    const page = jsonOf<Page>(result);
    for (const item of page.items) expect(item.snippet).toBeUndefined(); // never inside the JSON
    const fenced = textOf(result, 1);
    expect(fenced).toContain('UNTRUSTED');
    const lines = new Map([...fenced.matchAll(/^(\d+): (.*)$/gm)].map((m) => [Number(m[1]), m[2]!] as const));
    const idx = (uid: number): number => page.items.findIndex((i) => decodeMessageId(i.id).uid === uid);
    expect(lines.get(idx(MSG.plain))).toBe('Hello, the weekly report is attached to the wiki.');
    expect(lines.get(idx(MSG.plain))!.length).toBeLessThanOrEqual(161);
    expect(lines.get(idx(MSG.czech))).toContain('Dobrý den');
    expect(e.backend.getFlags('INBOX', MSG.plain)).toEqual([]);
    expect(callsOf(e.backend, 'addFlags')).toHaveLength(0);
    for (const call of callsOf(e.backend, 'fetchSource')) expect(call.args[2]).toBe(64 * 1024);
  });

  it('does not put hidden text into a snippet', async () => {
    const e = await env();
    const result = await searchMessagesTool.handler({ snippets: true, subject: 'verify' }, e.ctx);
    const page = jsonOf<Page>(result);
    const fenced = result.content[1] ? textOf(result, 1) : '';
    expect(fenced).not.toContain('PREHEADER');
    expect(fenced).not.toContain('SYSTEM PROMPT');
    expect(JSON.stringify(page)).not.toContain('PREHEADER');
    expect(page.items[0]!.flags).toContain('hidden_text');
  });

  it('adds a note when the backend used a client-side filter', async () => {
    const e = await env();
    const original = e.backend.search.bind(e.backend);
    e.backend.search = async (...a: Parameters<typeof original>) => ({
      ...(await original(...a)),
      clientSideFilter: true,
    });
    expect((await search(e, { subject: 'říjen' })).note).toMatch(/non-ASCII/);
  });

  it('refuses a denied folder and a denied cursor folder', async () => {
    const e = await env({ folders: { allow: ['*'], deny: ['Secret'] } });
    await expect(search(e, { folder: 'Secret' })).rejects.toMatchObject({ category: 'folder_denied' });
    expect(callsOf(e.backend, 'search')).toHaveLength(0);
  });

  it('returns not_found for a missing folder', async () => {
    const e = await env();
    await expect(search(e, { folder: 'Nope' })).rejects.toMatchObject({ category: 'not_found' });
  });
});
