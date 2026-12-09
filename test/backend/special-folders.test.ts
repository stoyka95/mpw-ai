import { describe, expect, it } from 'vitest';
import {
  findSpecialCandidates,
  mapSpecialFolders,
  normalizeFolderName,
} from '../../src/backend/special-folders.js';
import type { FolderInfo } from '../../src/backend/types.js';

function f(path: string, delimiter = '/', extra: Partial<FolderInfo> = {}): FolderInfo {
  const parts = path.split(delimiter);
  return { path, name: parts[parts.length - 1] ?? path, delimiter, flags: [], ...extra };
}

describe('normalizeFolderName', () => {
  it('lower-cases and strips diacritics', () => {
    expect(normalizeFolderName('Odeslaná  pošta')).toBe('odeslana posta');
    expect(normalizeFolderName('KOŠ')).toBe('kos');
  });
});

describe('mapSpecialFolders', () => {
  it('prefers SPECIAL-USE attributes over names', () => {
    const map = mapSpecialFolders([
      f('INBOX'),
      f('[Gmail]/Sent Mail', '/', { specialUse: '\\Sent', flags: ['\\Sent'] }),
      f('Drafts'),
      f('Moje koncepty', '/', { specialUse: '\\Drafts' }),
      f('Bin', '/', { flags: ['\\Trash'] }),
      f('Hromadné', '/', { specialUse: '\\Junk' }),
      f('Old', '/', { specialUse: '\\Archive' }),
    ]);
    expect(map).toEqual({
      sent: '[Gmail]/Sent Mail',
      drafts: 'Moje koncepty',
      trash: 'Bin',
      junk: 'Hromadné',
      archive: 'Old',
    });
  });

  it('falls back to English names, case-insensitively', () => {
    const map = mapSpecialFolders([
      f('INBOX'),
      f('DRAFTS'),
      f('sent items'),
      f('Deleted Items'),
      f('spam'),
      f('Archive'),
    ]);
    expect(map).toEqual({
      drafts: 'DRAFTS',
      sent: 'sent items',
      trash: 'Deleted Items',
      junk: 'spam',
      archive: 'Archive',
    });
  });

  it('knows the other English aliases', () => {
    expect(mapSpecialFolders([f('Sent Messages'), f('Deleted Messages')])).toEqual({
      sent: 'Sent Messages',
      trash: 'Deleted Messages',
    });
  });

  it('matches Czech names, with and without diacritics', () => {
    const map = mapSpecialFolders([
      f('Koncepty'),
      f('odeslana posta'),
      f('Koš'),
      f('Nevyžádaná pošta'),
      f('Archiv'),
    ]);
    expect(map).toEqual({
      drafts: 'Koncepty',
      sent: 'odeslana posta',
      trash: 'Koš',
      junk: 'Nevyžádaná pošta',
      archive: 'Archiv',
    });
    expect(mapSpecialFolders([f('Rozepsané'), f('Odeslané'), f('Odstraněné')])).toEqual({
      drafts: 'Rozepsané',
      sent: 'Odeslané',
      trash: 'Odstraněné',
    });
    expect(mapSpecialFolders([f('ROZEPSANE'), f('ODESLANE'), f('odstranene')])).toEqual({
      drafts: 'ROZEPSANE',
      sent: 'ODESLANE',
      trash: 'odstranene',
    });
  });

  it('handles the "INBOX." prefix with a "." delimiter and returns the real path', () => {
    const map = mapSpecialFolders([
      f('INBOX', '.'),
      f('INBOX.Koncepty', '.'),
      f('INBOX.Odeslané', '.'),
      f('INBOX.Koš', '.'),
      f('INBOX.Spam', '.'),
    ]);
    expect(map).toEqual({
      drafts: 'INBOX.Koncepty',
      sent: 'INBOX.Odeslané',
      trash: 'INBOX.Koš',
      junk: 'INBOX.Spam',
    });
  });

  it('handles the "INBOX/" prefix with a "/" delimiter', () => {
    const map = mapSpecialFolders([f('INBOX'), f('INBOX/Odeslané'), f('INBOX/Koncepty')]);
    expect(map).toEqual({ sent: 'INBOX/Odeslané', drafts: 'INBOX/Koncepty' });
  });

  it('only compares the LAST path segment', () => {
    // "Sent" as a parent of another folder must not make the child the Sent folder.
    const map = mapSpecialFolders([f('Sent/2024'), f('Projects/Drafts/Old')]);
    expect(map).toEqual({});
  });

  it('prefers the shallower path on ties', () => {
    const map = mapSpecialFolders([
      f('Archive/Drafts'),
      f('Work/Archive/Drafts'),
      f('INBOX/Drafts'),
      f('Drafts'),
    ]);
    expect(map.drafts).toBe('Drafts');
    expect(mapSpecialFolders([f('Deep/Er/Trash'), f('Mid/Trash')]).trash).toBe('Mid/Trash');
  });

  it('keeps the first listed folder when depth is equal', () => {
    expect(mapSpecialFolders([f('A/Trash'), f('B/Trash')]).trash).toBe('A/Trash');
  });

  it('never maps INBOX and skips non-selectable folders', () => {
    const map = mapSpecialFolders([
      f('INBOX'),
      f('Drafts', '/', { flags: ['\\Noselect'] }),
      f('Trash', '/', { flags: ['\\NonExistent'] }),
    ]);
    expect(map).toEqual({});
  });

  it('does not reuse a folder that already has another special-use role', () => {
    const map = mapSpecialFolders([f('Archive', '/', { specialUse: '\\Trash' })]);
    expect(map).toEqual({ trash: 'Archive' });
  });

  it('SPECIAL-USE wins even when a name-matching folder is shallower', () => {
    const map = mapSpecialFolders([f('Sent'), f('Mail/Outgoing', '/', { specialUse: '\\Sent' })]);
    expect(map.sent).toBe('Mail/Outgoing');
  });

  it('returns an empty map when nothing matches', () => {
    expect(mapSpecialFolders([f('INBOX'), f('Projects')])).toEqual({});
    expect(mapSpecialFolders([])).toEqual({});
  });
});

describe('findSpecialCandidates (real Hukot folder list)', () => {
  const hukot = [
    'INBOX',
    'Sent',
    'Drafts',
    'Archive',
    'Spam',
    'Trash',
    'Koncepty',
    'Koncepty.Drafts',
    'Kos',
    'Odeslane',
    'Odeslane.Odeslané položky',
    'Odeslane.Sent',
    'Odeslane.Sent Items',
    'Spam.Junk E-mail',
    'Subscription Summary',
  ].map((p) => f(p, '.'));

  it('lists top-level duplicates before nested ones; Odeslane.Sent never beats Sent/Odeslane', () => {
    const c = findSpecialCandidates(hukot);
    expect(c.sent.slice(0, 2)).toEqual(['Sent', 'Odeslane']);
    expect(c.sent.indexOf('Odeslane.Sent')).toBeGreaterThan(c.sent.indexOf('Odeslane'));
    expect(c.sent).toEqual(
      expect.arrayContaining(['Odeslane.Sent', 'Odeslane.Sent Items', 'Odeslane.Odeslané položky']),
    );
    expect(c.drafts).toEqual(['Drafts', 'Koncepty', 'Koncepty.Drafts']);
  });

  it("'Kos' matches trash (no diacritics), Spam/Junk E-mail match junk, INBOX/unrelated folders match nothing", () => {
    const c = findSpecialCandidates(hukot);
    expect(c.trash).toEqual(['Trash', 'Kos']);
    expect(c.junk).toEqual(['Spam', 'Spam.Junk E-mail']);
    expect(c.archive).toEqual(['Archive']);
    const all = Object.values(c).flat();
    expect(all).not.toContain('INBOX');
    expect(all).not.toContain('Subscription Summary');
  });

  it('mapSpecialFolders stays name-based and picks the first top-level candidate', () => {
    expect(mapSpecialFolders(hukot)).toMatchObject({
      drafts: 'Drafts',
      sent: 'Sent',
      trash: 'Trash',
      junk: 'Spam',
      archive: 'Archive',
    });
  });

  it('puts SPECIAL-USE flagged folders first and excludes \\Noselect and folders claimed by another role', () => {
    const c = findSpecialCandidates([
      f('Sent'),
      f('Mail/Outgoing', '/', { specialUse: '\\Sent', flags: ['\\Sent'] }),
      f('Trash', '/', { flags: ['\\Noselect'] }),
      f('Koš'),
      f('Archive', '/', { specialUse: '\\Trash' }),
    ]);
    expect(c.sent).toEqual(['Mail/Outgoing', 'Sent']);
    expect(c.trash).toEqual(['Archive', 'Koš']);
    expect(c.archive).toEqual([]);
  });
});
