import { describe, expect, it } from 'vitest';
import { mapSpecialFolders, normalizeFolderName } from '../../src/backend/special-folders.js';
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
