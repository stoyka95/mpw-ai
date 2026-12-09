import { afterEach, describe, expect, it } from 'vitest';
import type { FakeFolder } from '../../src/backend/fake.js';
import { accountStatusTool } from '../../src/tools/account-status.js';
import { createDraftTool } from '../../src/tools/create-draft.js';
import { listFoldersTool } from '../../src/tools/list-folders.js';
import { moveMessagesTool } from '../../src/tools/move-messages.js';
import { trashMessagesTool } from '../../src/tools/trash-messages.js';
import { callsOf, idOf, jsonOf, makeAccount, makeEnv, type TestEnv } from './helpers.js';

const envs: TestEnv[] = [];
async function env(opts?: Parameters<typeof makeEnv>[0]): Promise<TestEnv> {
  const e = await makeEnv(opts);
  envs.push(e);
  return e;
}
afterEach(() => {
  while (envs.length) envs.pop()!.cleanup();
});

const mail = (date: string): string =>
  `Date: ${date}\r\nFrom: a@example.test\r\nTo: b@example.test\r\nSubject: s\r\nMessage-ID: <m${date.length}@example.test>\r\n\r\nbody\r\n`;
const OLD = 'Mon, 01 Jun 2026 10:00:00 +0000';
const NEW = 'Tue, 01 Dec 2026 10:00:00 +0000';

function folder(path: string, dates: string[] = [], extra: Partial<FakeFolder> = {}): FakeFolder {
  return {
    path,
    uidValidity: 7,
    messages: dates.map((d, i) => ({ uid: i + 1, raw: mail(d), flags: ['\\Seen'] })),
    ...extra,
  };
}

/** Hukot-like mailbox without SPECIAL-USE: English and Czech duplicates, the Czech ones are the active ones. */
function duplicates(): FakeFolder[] {
  return [
    folder('INBOX', [NEW, NEW]),
    folder('Drafts'),
    folder('Koncepty', [NEW]),
    folder('Sent', [OLD]),
    folder('Odeslane', [OLD, NEW]),
    folder('Odeslane/Sent', [NEW]),
    folder('Trash'),
    folder('Kos', [OLD]),
    folder('Spam'),
    folder('Archive'),
  ];
}

describe('tools use the resolved (active) special folders', () => {
  it('create_draft saves into the active duplicate (Koncepty)', async () => {
    const e = await env({ permissions: ['draft'], folderSet: duplicates() });
    const r = jsonOf<{ folder: string }>(
      await createDraftTool.handler({ to: ['a@example.test'], subject: 's', body: 'b' }, e.ctx),
    );
    expect(r.folder).toBe('Koncepty');
    expect(callsOf(e.backend, 'append')[0]?.args[0]).toBe('Koncepty');
  });

  it('trash_messages moves into the active Trash duplicate (Kos)', async () => {
    const e = await env({ permissions: ['trash'], folderSet: duplicates() });
    const r = jsonOf<{ trashed: number; trashFolder: string }>(
      await trashMessagesTool.handler({ ids: [idOf(1, 'INBOX', 7)] }, e.ctx),
    );
    expect(r).toEqual({ trashed: 1, trashFolder: 'Kos' });
  });

  it('list_folders and account_status report the resolved role', async () => {
    const e = await env({ folderSet: duplicates() });
    const folders = jsonOf<{ path: string; role: string | null }[]>(await listFoldersTool.handler({}, e.ctx));
    const role = (p: string): string | null | undefined => folders.find((f) => f.path === p)?.role;
    expect(role('Odeslane')).toBe('sent');
    expect(role('Sent')).toBeNull();
    expect(role('Kos')).toBe('trash');
    expect(role('Koncepty')).toBe('drafts');
    const status = jsonOf<{ specialFolders: Record<string, string> }>(
      await accountStatusTool.handler({}, e.ctx),
    );
    expect(status.specialFolders).toMatchObject({ sent: 'Odeslane', trash: 'Kos', drafts: 'Koncepty' });
  });

  it('config override wins over detection', async () => {
    const e = await env({
      accounts: {
        main: makeAccount(['draft'], {
          folders: { allow: ['*'], deny: [], special: { drafts: 'Drafts' } },
        }),
      },
      folderSet: duplicates(),
    });
    const r = jsonOf<{ folder: string }>(
      await createDraftTool.handler({ to: ['a@example.test'], subject: 's', body: 'b' }, e.ctx),
    );
    expect(r.folder).toBe('Drafts');
  });

  it('an override that does not exist is a config error', async () => {
    const e = await env({
      accounts: {
        main: makeAccount(['draft'], { folders: { allow: ['*'], deny: [], special: { drafts: 'Nope' } } }),
      },
      folderSet: duplicates(),
    });
    await expect(
      createDraftTool.handler({ to: ['a@example.test'], subject: 's', body: 'b' }, e.ctx),
    ).rejects.toMatchObject({ category: 'config' });
  });

  it('the resolution is cached per account for the server lifetime', async () => {
    const e = await env({ permissions: ['draft', 'trash'], folderSet: duplicates() });
    await createDraftTool.handler({ to: ['a@example.test'], subject: 's', body: 'b' }, e.ctx);
    const probes = (): number =>
      e.backend.calls.filter((c) => c.method === 'folderStatus' && c.args[0] === 'Odeslane').length;
    const before = probes();
    expect(before).toBeGreaterThan(0);
    await trashMessagesTool.handler({ ids: [idOf(1, 'INBOX', 7)] }, e.ctx);
    await listFoldersTool.handler({}, e.ctx); // list_folders probes every folder for counts itself
    const afterStatuses = e.backend.calls.filter(
      (c) => c.method === 'search' && c.args[0] === 'Odeslane',
    ).length;
    expect(afterStatuses).toBe(1); // the resolver searched Odeslane exactly once
  });
});

describe('folder policy still applies to chosen and overridden folders', () => {
  it('trash_messages: a denied duplicate is never read; an allowed one is used', async () => {
    const e = await env({
      permissions: ['trash'],
      folders: { allow: ['*'], deny: ['Kos'] },
      folderSet: duplicates(),
    });
    // Kos is denied: the resolver never reads it and falls back to the allowed Trash.
    const r = jsonOf<{ trashFolder: string }>(
      await trashMessagesTool.handler({ ids: [idOf(1, 'INBOX', 7)] }, e.ctx),
    );
    expect(r.trashFolder).toBe('Trash');
    expect(e.backend.calls.filter((c) => c.method === 'folderStatus' && c.args[0] === 'Kos')).toHaveLength(0);
  });

  it('a denied override is rejected with folder_denied', async () => {
    const e = await env({
      accounts: {
        main: makeAccount(['draft'], {
          folders: { allow: ['*'], deny: ['Koncepty'], special: { drafts: 'Koncepty' } },
        }),
      },
      folderSet: duplicates(),
    });
    await expect(
      createDraftTool.handler({ to: ['a@example.test'], subject: 's', body: 'b' }, e.ctx),
    ).rejects.toMatchObject({ category: 'folder_denied' });
  });

  it('account_status hides special folders the policy denies', async () => {
    const e = await env({ folders: { allow: ['INBOX', 'Odeslane'], deny: [] }, folderSet: duplicates() });
    const status = jsonOf<{ specialFolders: Record<string, string> }>(
      await accountStatusTool.handler({}, e.ctx),
    );
    expect(status.specialFolders).toEqual({ sent: 'Odeslane' });
  });
});

describe('move_messages gates ALL trash/junk candidates and overrides', () => {
  it('moving into any trash/junk duplicate (also below it, or an overridden one) needs the trash permission', async () => {
    const set = [...duplicates(), folder('Trash/old'), folder('Mimo/Bin2'), folder('Projects')];
    const e = await env({
      accounts: {
        main: makeAccount(['organize'], {
          folders: { allow: ['*'], deny: [], special: { trash: 'Mimo/Bin2' } },
        }),
      },
      folderSet: set,
    });
    const id = idOf(1, 'INBOX', 7);
    for (const toFolder of ['Trash', 'Kos', 'Spam', 'Trash/old', 'Mimo/Bin2']) {
      await expect(moveMessagesTool.handler({ ids: [id], toFolder }, e.ctx)).rejects.toMatchObject({
        category: 'permission_denied',
      });
    }
    const ok = jsonOf<{ moved: number }>(
      await moveMessagesTool.handler({ ids: [id], toFolder: 'Projects' }, e.ctx),
    );
    expect(ok.moved).toBe(1);
    expect(callsOf(e.backend, 'move')).toHaveLength(1);
  });
});
