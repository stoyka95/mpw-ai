import { describe, expect, it } from 'vitest';
import { FakeBackend, type FakeFolder } from '../../src/backend/fake.js';
import { resolveSpecialFolders } from '../../src/backend/special-resolve.js';
import { isFolderAllowed } from '../../src/security/policy.js';
import { MpwError } from '../../src/errors.js';
import type { AccountConfig } from '../../src/config/schema.js';

function mail(date: string, subject = 'x'): string {
  return `Date: ${date}\r\nFrom: a@example.test\r\nTo: b@example.test\r\nSubject: ${subject}\r\nMessage-ID: <${Math.random().toString(36).slice(2)}@example.test>\r\n\r\nbody\r\n`;
}
const OLD = 'Mon, 01 Jun 2026 10:00:00 +0000';
const MID = 'Tue, 01 Sep 2026 10:00:00 +0000';
const NEW = 'Tue, 01 Dec 2026 10:00:00 +0000';

function folder(path: string, dates: string[] = [], extra: Partial<FakeFolder> = {}): FakeFolder {
  return {
    path,
    uidValidity: 1,
    messages: dates.map((d, i) => ({ uid: i + 1, raw: mail(d), flags: ['\\Seen'] })),
    ...extra,
  };
}

function backend(folders: FakeFolder[], delimiter = '.'): FakeBackend {
  return new FakeBackend({ folders, delimiter });
}

async function resolve(
  b: FakeBackend,
  overrides = {},
  isAllowed?: (p: string) => boolean,
): ReturnType<typeof resolveSpecialFolders> {
  return resolveSpecialFolders(b, await b.listFolders(), overrides, isAllowed ? { isAllowed } : {});
}

describe('resolveSpecialFolders', () => {
  it('override wins over everything and must exist', async () => {
    const b = backend([folder('INBOX'), folder('Sent', [NEW]), folder('Odeslane', [OLD])]);
    const r = await resolve(b, { sent: 'Odeslane' });
    expect(r.mapping.sent).toBe('Odeslane');
    expect(r.details.sent?.reason).toBe('override');
    await expect(resolve(b, { sent: 'Neexistuje' })).rejects.toMatchObject({ category: 'config' });
    await expect(resolve(b, { sent: 'Neexistuje' })).rejects.toBeInstanceOf(MpwError);
  });

  it('an override may point at a folder that has no special name', async () => {
    const b = backend([folder('INBOX'), folder('Moje.Odeslane')]);
    const r = await resolve(b, { sent: 'Moje.Odeslane' });
    expect(r.mapping.sent).toBe('Moje.Odeslane');
    expect(r.allCandidates.sent).toContain('Moje.Odeslane');
  });

  it('SPECIAL-USE flag beats a more recent name-matched duplicate', async () => {
    const b = backend([
      folder('INBOX'),
      folder('Mail.Outgoing', [OLD], { specialUse: '\\Sent' }),
      folder('Sent', [NEW]),
    ]);
    const r = await resolve(b);
    expect(r.mapping.sent).toBe('Mail.Outgoing');
    expect(r.details.sent?.reason).toBe('special-use');
  });

  it('a single candidate is used as is', async () => {
    const r = await resolve(backend([folder('INBOX'), folder('Archive')]));
    expect(r.details.archive).toMatchObject({ chosen: 'Archive', reason: 'only-candidate' });
    expect(r.mapping.junk).toBeUndefined();
    expect(r.details.junk).toBeUndefined();
  });

  it('most recent newest message wins among top-level duplicates', async () => {
    const b = backend([
      folder('INBOX'),
      folder('Sent', [OLD, MID]),
      folder('Odeslane', [OLD, MID, OLD, OLD, OLD]),
      // the newest message is the one with the highest UID, not the highest date in the folder
    ]);
    const r = await resolve(b);
    // newest (highest UID) of Sent = MID, of Odeslane = OLD
    expect(r.mapping.sent).toBe('Sent');
    expect(r.details.sent?.reason).toBe('most-recent');
    expect(r.details.sent?.candidates).toEqual([
      { path: 'Sent', messages: 2, newest: new Date(MID).toISOString() },
      { path: 'Odeslane', messages: 5, newest: new Date(OLD).toISOString() },
    ]);
  });

  it('Odeslane (Czech webmail) wins when its newest message is newer than Sent', async () => {
    const b = backend([folder('INBOX'), folder('Sent', [OLD]), folder('Odeslane', [OLD, NEW])]);
    const r = await resolve(b);
    expect(r.mapping.sent).toBe('Odeslane');
    expect(r.details.sent?.reason).toBe('most-recent');
  });

  it('more messages decide when the newest dates are equal', async () => {
    const b = backend([folder('INBOX'), folder('Drafts', [NEW]), folder('Koncepty', [OLD, NEW])]);
    const r = await resolve(b);
    expect(r.mapping.drafts).toBe('Koncepty');
    expect(r.details.drafts?.reason).toBe('most-messages');
  });

  it('empty folders lose to a non-empty one; all empty falls back to the name default', async () => {
    const r = await resolve(
      backend([folder('INBOX'), folder('Trash'), folder('Kos', [OLD]), folder('Sent'), folder('Odeslane')]),
    );
    expect(r.mapping.trash).toBe('Kos');
    expect(r.details.trash?.reason).toBe('most-messages');
    expect(r.mapping.sent).toBe('Sent');
    expect(r.details.sent?.reason).toBe('name');
  });

  it('prefers top-level candidates over nested ones, even when the nested one is newer', async () => {
    const b = backend([
      folder('INBOX'),
      folder('Sent', [OLD]),
      folder('Odeslane', [MID]),
      folder('Odeslane.Sent', [NEW]),
      folder('Odeslane.Sent Items', [NEW]),
    ]);
    const r = await resolve(b);
    expect(r.mapping.sent).toBe('Odeslane');
  });

  it('uses nested candidates only when every top-level one is empty', async () => {
    const b = backend([folder('INBOX'), folder('Sent'), folder('Odeslane'), folder('Odeslane.Sent', [NEW])]);
    expect((await resolve(b)).mapping.sent).toBe('Odeslane.Sent');
  });

  it('is read-only and bounded: one status + one search + one envelope fetch per candidate, max 6 candidates', async () => {
    const many = [
      'Sent',
      'Sent Items',
      'Sent Messages',
      'Odeslané',
      'Odeslaná pošta',
      'Odeslané položky',
    ].map((p) => folder(p, [OLD, NEW]));
    const extra = folder('Odeslane', [NEW]); // 7th candidate: never probed
    const b = backend([folder('INBOX'), ...many, extra]);
    const r = await resolve(b);
    expect(r.details.sent?.candidates).toHaveLength(6);
    expect(r.allCandidates.sent).toHaveLength(7);
    const probed = b.calls.filter((c) => c.method === 'folderStatus' && c.args[0] !== undefined);
    expect(probed.filter((c) => c.args[0] === 'Odeslane')).toHaveLength(0);
    for (const m of many) {
      expect(b.calls.filter((c) => c.method === 'folderStatus' && c.args[0] === m.path)).toHaveLength(1);
      expect(b.calls.filter((c) => c.method === 'fetchEnvelopes' && c.args[0] === m.path)).toHaveLength(1);
    }
    expect(
      b.calls.some((c) => ['addFlags', 'removeFlags', 'move', 'append', 'fetchSource'].includes(c.method)),
    ).toBe(false);
    for (const m of many) expect(b.getFlags(m.path, 1)).toEqual(['\\Seen']);
  });

  it('never reads folders the policy denies and picks an allowed candidate instead', async () => {
    const b = backend([folder('INBOX'), folder('Sent', [OLD]), folder('Odeslane', [NEW])]);
    const account = {
      folders: { allow: ['*'], deny: ['Odeslane'] },
    } as unknown as AccountConfig;
    const r = await resolve(b, {}, (p) => isFolderAllowed(account, p));
    expect(r.mapping.sent).toBe('Sent');
    expect(b.calls.filter((c) => c.args[0] === 'Odeslane' && c.method !== 'listFolders')).toHaveLength(0);
    // ...but the denied folder stays in the gating list
    expect(r.allCandidates.sent).toContain('Odeslane');
  });

  it('when no candidate is allowed the name default is returned (the caller reports folder_denied)', async () => {
    const b = backend([folder('INBOX'), folder('Trash', [OLD]), folder('Kos', [NEW])]);
    const r = await resolve(b, {}, () => false);
    expect(r.mapping.trash).toBe('Trash');
    expect(b.calls.filter((c) => c.method === 'folderStatus')).toHaveLength(0);
  });

  it('the real Hukot list resolves to the active top-level folders', async () => {
    const b = backend([
      folder('INBOX', [NEW]),
      folder('Sent'),
      folder('Drafts'),
      folder('Archive'),
      folder('Spam'),
      folder('Trash'),
      folder('Koncepty', [MID]),
      folder('Koncepty.Drafts'),
      folder('Kos', [OLD]),
      folder('Odeslane', [NEW]),
      folder('Odeslane.Odeslané položky', [NEW]),
      folder('Odeslane.Sent', [NEW]),
      folder('Odeslane.Sent Items', [NEW]),
      folder('Spam.Junk E-mail', [OLD]),
      folder('Subscription Summary'),
    ]);
    const r = await resolve(b);
    expect(r.mapping).toEqual({
      drafts: 'Koncepty',
      sent: 'Odeslane',
      trash: 'Kos',
      junk: 'Spam.Junk E-mail',
      archive: 'Archive',
    });
  });
});
