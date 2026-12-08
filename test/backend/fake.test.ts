import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { FakeBackend } from '../../src/backend/fake.js';
import { MpwError } from '../../src/errors.js';

const fixture = (name: string): string =>
  readFileSync(fileURLToPath(new URL(`../fixtures/mail/${name}`, import.meta.url)), 'utf8');

function make(): FakeBackend {
  return new FakeBackend({
    accountId: 'work',
    folders: [
      {
        path: 'INBOX',
        uidValidity: 7,
        messages: [
          {
            uid: 1,
            raw: fixture('plain.eml'),
            flags: ['\\Seen'],
            internalDate: new Date('2026-11-02T10:00:00Z'),
          },
          {
            uid: 2,
            raw: fixture('diacritics.eml'),
            flags: [],
            internalDate: new Date('2026-11-17T08:30:00Z'),
          },
          {
            uid: 5,
            raw: fixture('attachment.eml'),
            flags: ['\\Flagged'],
            internalDate: new Date('2026-11-25T12:00:00Z'),
          },
        ],
      },
      { path: 'Drafts', specialUse: '\\Drafts', uidValidity: 8, messages: [] },
      { path: 'Trash', specialUse: '\\Trash', uidValidity: 9, messages: [] },
    ],
  });
}

describe('FakeBackend', () => {
  it('lists folders, status and capabilities, and records calls', async () => {
    const b = make();
    expect(b.accountId).toBe('work');
    const folders = await b.listFolders();
    expect(folders.map((f) => f.path)).toEqual(['INBOX', 'Drafts', 'Trash']);
    expect(folders[1]).toMatchObject({ specialUse: '\\Drafts', name: 'Drafts', delimiter: '/' });
    expect(await b.folderStatus('INBOX')).toEqual({ path: 'INBOX', messages: 3, unseen: 2, uidValidity: 7 });
    expect(await b.capabilities()).toContain('MOVE');
    expect(b.calls.map((c) => c.method)).toEqual(['listFolders', 'folderStatus', 'capabilities']);
  });

  it('searches newest first and by seen/flagged flags', async () => {
    const b = make();
    expect((await b.search('INBOX', {})).uids).toEqual([5, 2, 1]);
    expect((await b.search('INBOX', { seen: false })).uids).toEqual([5, 2]);
    expect((await b.search('INBOX', { seen: true })).uids).toEqual([1]);
    expect((await b.search('INBOX', { flagged: true })).uids).toEqual([5]);
    const r = await b.search('INBOX', {});
    expect(r).toMatchObject({ uidValidity: 7, clientSideFilter: false });
  });

  it('matches from/to/subject/text case-insensitively and keeps diacritics', async () => {
    const b = make();
    expect((await b.search('INBOX', { from: 'ALICE' })).uids).toEqual([1]);
    expect((await b.search('INBOX', { to: 'user@EXAMPLE.test' })).uids).toEqual([5, 2, 1]);
    expect((await b.search('INBOX', { subject: 'faktura' })).uids).toEqual([2]);
    expect((await b.search('INBOX', { subject: 'říjen' })).uids).toEqual([2]);
    // diacritics are kept: no ascii folding
    expect((await b.search('INBOX', { subject: 'rijen' })).uids).toEqual([]);
    expect((await b.search('INBOX', { text: 'žluťoučký' })).uids).toEqual([2]);
    expect((await b.search('INBOX', { text: 'CONTRACT' })).uids).toEqual([5]);
    expect((await b.search('INBOX', { from: 'Josef Novák' })).uids).toEqual([2]);
  });

  it('filters by since (inclusive) and before (exclusive) on dates', async () => {
    const b = make();
    expect((await b.search('INBOX', { since: new Date('2026-11-17T08:30:00Z') })).uids).toEqual([5, 2]);
    expect((await b.search('INBOX', { before: new Date('2026-11-17T08:30:00Z') })).uids).toEqual([1]);
    expect(
      (
        await b.search('INBOX', {
          since: new Date('2026-11-10T00:00:00Z'),
          before: new Date('2026-11-20T00:00:00Z'),
        })
      ).uids,
    ).toEqual([2]);
  });

  it('combines criteria with AND', async () => {
    const b = make();
    expect((await b.search('INBOX', { to: 'user', seen: false, subject: 'contract' })).uids).toEqual([5]);
    expect((await b.search('INBOX', { subject: 'contract', seen: true })).uids).toEqual([]);
  });

  it('builds envelopes, hasAttachments and flags from the parsed message', async () => {
    const b = make();
    const [cz, att, plain] = await b.fetchEnvelopes('INBOX', [2, 5, 1]);
    expect(cz).toMatchObject({
      uid: 2,
      uidValidity: 7,
      folder: 'INBOX',
      subject: 'Faktura za říjen',
      messageId: '<cz-1@example.test>',
      inReplyTo: '<plain-1@example.test>',
      from: [{ name: 'Josef Novák', address: 'josef@example.test' }],
      cc: [{ name: 'Bob', address: 'bob@example.test' }],
      hasAttachments: false,
      flags: [],
      date: '2026-11-17T08:30:00.000Z',
    });
    expect(att).toMatchObject({ uid: 5, hasAttachments: true, flags: ['\\Flagged'] });
    expect(plain).toMatchObject({ uid: 1, hasAttachments: false, replyTo: [], flags: ['\\Seen'] });
    expect(plain?.size).toBe(Buffer.byteLength(fixture('plain.eml')));
    // unknown uids are skipped
    expect(await b.fetchEnvelopes('INBOX', [99])).toEqual([]);
  });

  it('fetchSource never changes flags and respects maxBytes', async () => {
    const b = make();
    const full = await b.fetchSource('INBOX', 2, 1_000_000);
    expect(full.truncated).toBe(false);
    expect(full.uidValidity).toBe(7);
    expect(full.source.toString('utf8')).toBe(fixture('diacritics.eml'));
    expect(b.getFlags('INBOX', 2)).toEqual([]);

    const cut = await b.fetchSource('INBOX', 2, 50);
    expect(cut.truncated).toBe(true);
    expect(cut.source.length).toBe(50);
    expect(cut.size).toBe(full.size);
    expect(b.getFlags('INBOX', 2)).toEqual([]);
    await expect(b.fetchSource('INBOX', 99, 10)).rejects.toMatchObject({ category: 'not_found' });
  });

  it('adds and removes flags case-insensitively without duplicates', async () => {
    const b = make();
    await b.addFlags('INBOX', [2], ['\\Seen', '\\SEEN', '\\Flagged']);
    expect(b.getFlags('INBOX', 2)).toEqual(['\\Seen', '\\Flagged']);
    await b.removeFlags('INBOX', [2, 99], ['\\seen']);
    expect(b.getFlags('INBOX', 2)).toEqual(['\\Flagged']);
  });

  it('refuses to set \\Deleted', async () => {
    const b = make();
    await expect(b.addFlags('INBOX', [1], ['\\Deleted'])).rejects.toMatchObject({
      category: 'permission_denied',
    });
    expect(b.getFlags('INBOX', 1)).toEqual(['\\Seen']);
  });

  it('move assigns new uids in the destination and removes from the source', async () => {
    const b = make();
    await b.move('INBOX', [2, 5], 'Trash');
    expect((await b.search('INBOX', {})).uids).toEqual([1]);
    const trash = await b.search('Trash', {});
    expect(trash.uids).toEqual([2, 1]);
    expect(b.getFlags('Trash', 2)).toEqual(['\\Flagged']);
    // uids are not reused: a message appended afterwards gets a fresh one
    const { uid } = await b.append('Trash', 'Subject: x\r\n\r\nbody', ['\\Seen']);
    expect(uid).toBe(3);
  });

  it('move keeps flags and content', async () => {
    const b = make();
    await b.move('INBOX', [5], 'Drafts');
    expect(b.getFlags('Drafts', 1)).toEqual(['\\Flagged']);
    const src = await b.fetchSource('Drafts', 1, 100_000);
    expect(src.source.toString('utf8')).toBe(fixture('attachment.eml'));
  });

  it('append adds messages (string and Buffer) with flags and returns the uid', async () => {
    const b = make();
    const first = await b.append('Drafts', 'Subject: draft one\r\n\r\nhi', ['\\Draft', '\\Seen']);
    const second = await b.append('Drafts', Buffer.from('Subject: draft two\r\n\r\nhi', 'utf8'), ['\\Draft']);
    expect(first.uid).toBe(1);
    expect(second.uid).toBe(2);
    expect(b.getFlags('Drafts', 1)).toEqual(['\\Draft', '\\Seen']);
    expect((await b.search('Drafts', { subject: 'draft two' })).uids).toEqual([2]);
  });

  it('addMessage and setUidValidity helpers work', async () => {
    const b = make();
    const uid = b.addMessage('INBOX', 'Subject: new\r\n\r\nx', ['\\Seen']);
    expect(uid).toBe(6);
    b.setUidValidity('INBOX', 99);
    expect((await b.folderStatus('INBOX')).uidValidity).toBe(99);
    expect((await b.search('INBOX', {})).uidValidity).toBe(99);
    expect(b.getFlags('INBOX', 6)).toEqual(['\\Seen']);
  });

  it('throws not_found for unknown folders on every folder method', async () => {
    const b = make();
    const nf = { category: 'not_found' };
    await expect(b.folderStatus('Nope')).rejects.toMatchObject(nf);
    await expect(b.search('Nope', {})).rejects.toMatchObject(nf);
    await expect(b.fetchEnvelopes('Nope', [1])).rejects.toMatchObject(nf);
    await expect(b.fetchSource('Nope', 1, 10)).rejects.toMatchObject(nf);
    await expect(b.addFlags('Nope', [1], ['\\Seen'])).rejects.toMatchObject(nf);
    await expect(b.removeFlags('Nope', [1], ['\\Seen'])).rejects.toMatchObject(nf);
    await expect(b.move('Nope', [1], 'INBOX')).rejects.toMatchObject(nf);
    await expect(b.move('INBOX', [1], 'Nope')).rejects.toMatchObject(nf);
    await expect(b.append('Nope', 'x', [])).rejects.toMatchObject(nf);
    await expect(b.folderStatus('Nope')).rejects.toBeInstanceOf(MpwError);
  });

  it('has no expunge/delete method and records calls with their arguments', async () => {
    const b = make();
    expect(
      Object.getOwnPropertyNames(Object.getPrototypeOf(b)).filter((n) => /expunge|delete/i.test(n)),
    ).toEqual([]);
    await b.search('INBOX', { from: 'a' });
    await b.fetchSource('INBOX', 1, 10);
    await b.close();
    expect(b.calls).toEqual([
      { method: 'search', args: ['INBOX', { from: 'a' }] },
      { method: 'fetchSource', args: ['INBOX', 1, 10] },
      { method: 'close', args: [] },
    ]);
  });

  it('honours a custom delimiter and capabilities', async () => {
    const b = new FakeBackend({
      folders: [{ path: 'INBOX.Koncepty', uidValidity: 1, messages: [] }],
      delimiter: '.',
      capabilities: ['IMAP4REV1'],
    });
    expect(b.accountId).toBe('fake');
    expect(await b.capabilities()).toEqual(['IMAP4REV1']);
    expect((await b.listFolders())[0]).toMatchObject({
      path: 'INBOX.Koncepty',
      name: 'Koncepty',
      delimiter: '.',
    });
  });
});
