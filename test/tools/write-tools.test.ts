import { simpleParser } from 'mailparser';
import { afterEach, describe, expect, it } from 'vitest';
import { decodeMessageId } from '../../src/ids.js';
import { DEFAULT_LIMITS } from '../../src/config/schema.js';
import { createDraftTool } from '../../src/tools/create-draft.js';
import { markMessagesTool } from '../../src/tools/mark-messages.js';
import { moveMessagesTool } from '../../src/tools/move-messages.js';
import { requestSendTool } from '../../src/tools/request-send.js';
import { trashMessagesTool } from '../../src/tools/trash-messages.js';
import { MSG, callsOf, idOf, jsonOf, makeAccount, makeEnv, type TestEnv } from './helpers.js';

const envs: TestEnv[] = [];
async function env(opts?: Parameters<typeof makeEnv>[0]): Promise<TestEnv> {
  const e = await makeEnv(opts);
  envs.push(e);
  return e;
}
afterEach(() => {
  while (envs.length) envs.pop()!.cleanup();
});

describe('create_draft', () => {
  it('appends an RFC 822 draft with [\\Draft, \\Seen] to the Drafts folder, From = account', async () => {
    const e = await env({ permissions: ['draft'] });
    const r = jsonOf<{ draftId: string; folder: string }>(
      await createDraftTool.handler(
        {
          to: ['bob@example.test'],
          cc: ['carol@example.test'],
          subject: 'Hello Příliš',
          body: 'Text of the draft',
          inReplyTo: '<orig-1@example.test>',
        },
        e.ctx,
      ),
    );
    expect(r.folder).toBe('Drafts');
    expect(decodeMessageId(r.draftId)).toMatchObject({ account: 'main', folder: 'Drafts', uidValidity: 222 });
    const call = callsOf(e.backend, 'append')[0]!;
    expect(call.args[0]).toBe('Drafts');
    expect(call.args[2]).toEqual(['\\Draft', '\\Seen']);
    const parsed = await simpleParser(call.args[1] as Buffer);
    expect(parsed.from?.value[0]?.address).toBe('user@example.test');
    expect(parsed.subject).toBe('Hello Příliš');
    expect(parsed.text?.trim()).toBe('Text of the draft');
    expect(parsed.inReplyTo).toBe('<orig-1@example.test>');
    expect(parsed.cc).toBeDefined();
  });

  it('finds a localized drafts folder (INBOX.Koncepty)', async () => {
    const e = await env({
      permissions: ['draft'],
      folderSet: [
        { path: 'INBOX', uidValidity: 1, messages: [] },
        { path: 'INBOX/Koncepty', uidValidity: 2, messages: [] },
      ],
    });
    const r = jsonOf<{ folder: string }>(
      await createDraftTool.handler({ to: ['a@example.test'], subject: 's', body: 'b' }, e.ctx),
    );
    expect(r.folder).toBe('INBOX/Koncepty');
  });

  it('errors when there is no drafts folder and when drafts folder is denied', async () => {
    const none = await env({
      permissions: ['draft'],
      folderSet: [{ path: 'INBOX', uidValidity: 1, messages: [] }],
    });
    await expect(
      createDraftTool.handler({ to: ['a@example.test'], subject: 's', body: 'b' }, none.ctx),
    ).rejects.toMatchObject({ category: 'not_found' });

    const denied = await env({ permissions: ['draft'], folders: { allow: ['*'], deny: ['Drafts'] } });
    await expect(
      createDraftTool.handler({ to: ['a@example.test'], subject: 's', body: 'b' }, denied.ctx),
    ).rejects.toMatchObject({ category: 'folder_denied' });
    expect(callsOf(denied.backend, 'append')).toHaveLength(0);
  });

  it('applies recipient checks', async () => {
    const e = await env({ permissions: ['draft'], limits: { maxRecipients: 1 } });
    await expect(
      createDraftTool.handler({ to: ['a@example.test', 'b@example.test'], subject: 's', body: 'b' }, e.ctx),
    ).rejects.toMatchObject({ category: 'limit_exceeded' });
    await expect(
      createDraftTool.handler({ to: ['not an address'], subject: 's', body: 'b' }, e.ctx),
    ).rejects.toMatchObject({ category: 'permission_denied' });
  });
});

describe('mark_messages', () => {
  it('sets and clears \\Seen and \\Flagged across folders, never \\Deleted', async () => {
    const e = await env({ permissions: ['organize'] });
    const r = jsonOf<{ updated: number }>(
      await markMessagesTool.handler(
        { ids: [idOf(MSG.plain), idOf(MSG.plain), idOf(MSG.czech)], seen: true, flagged: false },
        e.ctx,
      ),
    );
    expect(r.updated).toBe(2);
    expect(e.backend.getFlags('INBOX', MSG.plain)).toEqual(['\\Seen']);
    expect(e.backend.getFlags('INBOX', MSG.czech)).toEqual(['\\Seen']);
    await markMessagesTool.handler({ ids: [idOf(MSG.plain)], seen: false, flagged: true }, e.ctx);
    expect(e.backend.getFlags('INBOX', MSG.plain)).toEqual(['\\Flagged']);
    for (const c of [...callsOf(e.backend, 'addFlags'), ...callsOf(e.backend, 'removeFlags')]) {
      expect(JSON.stringify(c.args)).not.toContain('Deleted');
    }
  });

  it('requires seen or flagged and a fresh id; validates before mutating', async () => {
    const e = await env({ permissions: ['organize'] });
    await expect(markMessagesTool.handler({ ids: [idOf(1)] }, e.ctx)).rejects.toMatchObject({
      category: 'unsupported',
    });
    await expect(
      markMessagesTool.handler({ ids: [idOf(MSG.plain), idOf(2, 'INBOX', 5)], seen: true }, e.ctx),
    ).rejects.toMatchObject({ category: 'stale_id' });
    expect(callsOf(e.backend, 'addFlags')).toHaveLength(0);
  });

  it('refuses ids from a denied folder and mixed-account ids', async () => {
    const e = await env({ permissions: ['organize'], folders: { allow: ['*'], deny: ['Secret'] } });
    await expect(
      markMessagesTool.handler({ ids: [idOf(1, 'Secret', 666)], seen: true }, e.ctx),
    ).rejects.toMatchObject({ category: 'folder_denied' });
    await expect(
      markMessagesTool.handler({ ids: [idOf(1), idOf(1, 'INBOX', 111, 'other')], seen: true }, e.ctx),
    ).rejects.toMatchObject({ category: 'invalid_id' });
  });
});

describe('move_messages', () => {
  it('moves messages and reports the count', async () => {
    const e = await env({ permissions: ['organize'] });
    const r = jsonOf<{ moved: number }>(
      await moveMessagesTool.handler({ ids: [idOf(MSG.plain), idOf(MSG.czech)], toFolder: 'Archive' }, e.ctx),
    );
    expect(r.moved).toBe(2);
    expect(callsOf(e.backend, 'move')).toEqual([
      { method: 'move', args: ['INBOX', [MSG.plain, MSG.czech], 'Archive'] },
    ]);
    expect((await e.backend.folderStatus('Archive')).messages).toBe(2);
  });

  it('enforces the folder policy on source and destination', async () => {
    const e = await env({ permissions: ['organize'], folders: { allow: ['*'], deny: ['Secret'] } });
    await expect(
      moveMessagesTool.handler({ ids: [idOf(MSG.plain)], toFolder: 'Secret' }, e.ctx),
    ).rejects.toMatchObject({ category: 'folder_denied' });
    await expect(
      moveMessagesTool.handler({ ids: [idOf(1, 'Secret', 666)], toFolder: 'Archive' }, e.ctx),
    ).rejects.toMatchObject({ category: 'folder_denied' });
    expect(callsOf(e.backend, 'move')).toHaveLength(0);
  });

  it('cannot be used to reach Trash without the trash permission', async () => {
    const e = await env({ permissions: ['organize'] });
    await expect(
      moveMessagesTool.handler({ ids: [idOf(MSG.plain)], toFolder: 'Trash' }, e.ctx),
    ).rejects.toMatchObject({ category: 'permission_denied' });
    const withTrash = await env({ permissions: ['organize', 'trash'] });
    await moveMessagesTool.handler({ ids: [idOf(MSG.plain)], toFolder: 'Trash' }, withTrash.ctx);
    expect(callsOf(withTrash.backend, 'move')).toHaveLength(1);
  });
});

describe('trash_messages', () => {
  it('moves to the Trash folder and never calls anything but move', async () => {
    const e = await env({ permissions: ['trash'] });
    const r = jsonOf<{ trashed: number; trashFolder: string }>(
      await trashMessagesTool.handler({ ids: [idOf(MSG.plain), idOf(MSG.injection)] }, e.ctx),
    );
    expect(r).toEqual({ trashed: 2, trashFolder: 'Trash' });
    const mutating = e.backend.calls.filter((c) =>
      ['move', 'addFlags', 'removeFlags', 'append'].includes(c.method),
    );
    expect(mutating.map((c) => c.method)).toEqual(['move']);
    expect((await e.backend.folderStatus('Trash')).messages).toBe(2);
  });

  it('errors without a Trash folder and does not move anything', async () => {
    const e = await env({
      permissions: ['trash'],
      folderSet: [
        { path: 'INBOX', uidValidity: 111, messages: [{ uid: 1, raw: 'Subject: x\r\n\r\ny', flags: [] }] },
      ],
    });
    await expect(trashMessagesTool.handler({ ids: [idOf(1)] }, e.ctx)).rejects.toMatchObject({
      category: 'not_found',
    });
    expect(callsOf(e.backend, 'move')).toHaveLength(0);
  });

  it('respects the folder policy and skips messages already in Trash', async () => {
    const e = await env({ permissions: ['trash'], folders: { allow: ['*'], deny: ['Secret'] } });
    await expect(trashMessagesTool.handler({ ids: [idOf(1, 'Secret', 666)] }, e.ctx)).rejects.toMatchObject({
      category: 'folder_denied',
    });
    const r = jsonOf<{ trashed: number }>(
      await trashMessagesTool.handler({ ids: [idOf(1, 'Trash', 444)] }, e.ctx),
    );
    expect(r.trashed).toBe(0);
  });
});

describe('request_send', () => {
  it('creates a pending outbox entry and returns the approval command; never touches the mailbox', async () => {
    const e = await env({ permissions: ['send'] });
    const r = jsonOf<{ status: string; id: string; expiresAt: string; approve: string }>(
      await requestSendTool.handler(
        { to: ['bob@example.test'], subject: 'Hi', body: 'Body text', inReplyTo: '<x@example.test>' },
        e.ctx,
      ),
    );
    expect(r.status).toBe('pending_approval');
    expect(r.id).toMatch(/^ob_[0-9a-f]{12}$/);
    expect(r.approve).toBe(`mpw-ai outbox approve ${r.id}`);
    expect(Date.parse(r.expiresAt)).toBeGreaterThan(Date.now());
    expect(e.outboxEntries()).toMatchObject([
      { id: r.id, status: 'pending', from: 'user@example.test', to: ['bob@example.test'], cc: [] },
    ]);
    expect(e.backend.calls).toEqual([]);
  });

  it('checks recipients, allowed domains and the hourly send limit', async () => {
    const e = await env({
      accounts: { main: makeAccount(['send'], { allowedRecipientDomains: ['example.test'] }) },
      limits: { sendPerHour: 2, maxRecipients: 2 },
    });
    const send = (to: string[]) => requestSendTool.handler({ to, subject: 's', body: 'b' }, e.ctx);
    await expect(send(['x@evil.test'])).rejects.toMatchObject({ category: 'permission_denied' });
    await expect(send(['a@example.test', 'b@example.test', 'c@example.test'])).rejects.toMatchObject({
      category: 'limit_exceeded',
    });
    await send(['a@example.test']);
    await send(['a@example.test']);
    await expect(send(['a@example.test'])).rejects.toMatchObject({ category: 'rate_limited' });
    expect(e.outboxEntries()).toHaveLength(2);
    expect(DEFAULT_LIMITS.sendPerHour).toBe(10);
  });
});
