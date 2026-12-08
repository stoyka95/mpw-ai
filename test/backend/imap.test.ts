import type { FetchMessageObject, FetchQueryObject, ImapFlowOptions, SearchObject } from 'imapflow';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ImapBackend, toUidSet, type ImapClientLike } from '../../src/backend/imap.js';
import { MpwError } from '../../src/errors.js';

type Lock = { path: string; readOnly: boolean | undefined };

interface Mock {
  client: ImapClientLike;
  usable: { value: boolean };
  locks: Lock[];
  released: string[];
  spies: {
    connect: ReturnType<typeof vi.fn>;
    logout: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    search: ReturnType<typeof vi.fn>;
    fetch: ReturnType<typeof vi.fn>;
    fetchOne: ReturnType<typeof vi.fn>;
    messageFlagsAdd: ReturnType<typeof vi.fn>;
    messageFlagsRemove: ReturnType<typeof vi.fn>;
    messageMove: ReturnType<typeof vi.fn>;
    append: ReturnType<typeof vi.fn>;
    status: ReturnType<typeof vi.fn>;
    list: ReturnType<typeof vi.fn>;
    // Methods that must NEVER be called (not even part of ImapClientLike).
    messageDelete: ReturnType<typeof vi.fn>;
    mailboxDelete: ReturnType<typeof vi.fn>;
    expunge: ReturnType<typeof vi.fn>;
  };
  handlers: Map<string, (...a: unknown[]) => void>;
}

interface MockInit {
  capabilities?: string[];
  uidValidity?: bigint;
  connect?: () => Promise<void>;
  searchResults?: (query: SearchObject) => number[] | false | undefined | Error;
  messages?: FetchMessageObject[];
  fetchOne?: (seq: string, query: FetchQueryObject) => FetchMessageObject | false;
}

function msg(uid: number, extra: Partial<FetchMessageObject> = {}): FetchMessageObject {
  return { seq: uid, uid, ...extra };
}

function makeMock(init: MockInit = {}): Mock {
  const usable = { value: true };
  const locks: Lock[] = [];
  const released: string[] = [];
  const handlers = new Map<string, (...a: unknown[]) => void>();
  let mailbox: ImapClientLike['mailbox'] = false;
  const caps = new Map<string, boolean | number>(
    (init.capabilities ?? ['IMAP4REV1', 'MOVE', 'UIDPLUS']).map((c) => [c, true]),
  );
  const spies = {
    connect: vi.fn(init.connect ?? (async () => undefined)),
    logout: vi.fn(async () => undefined),
    close: vi.fn(() => undefined),
    search: vi.fn(async (query: SearchObject) => {
      const r = init.searchResults ? init.searchResults(query) : [3, 1, 2];
      if (r instanceof Error) throw r;
      return r;
    }),
    fetch: vi.fn((_range: string, _query: FetchQueryObject) =>
      (async function* () {
        for (const m of init.messages ?? []) yield m;
      })(),
    ),
    fetchOne: vi.fn(async (seq: string, query: FetchQueryObject) =>
      init.fetchOne ? init.fetchOne(seq, query) : false,
    ),
    messageFlagsAdd: vi.fn(async () => true),
    messageFlagsRemove: vi.fn(async () => true),
    messageMove: vi.fn(async () => ({ path: 'a', destination: 'b' })),
    append: vi.fn(async () => ({ uid: 42 })),
    status: vi.fn(async (path: string) => ({ path, messages: 10, unseen: 3, uidValidity: 777n })),
    list: vi.fn(async () => []),
    messageDelete: vi.fn(async () => true),
    mailboxDelete: vi.fn(async () => true),
    expunge: vi.fn(async () => true),
  };
  const client = {
    get usable() {
      return usable.value;
    },
    capabilities: caps,
    get mailbox() {
      return mailbox;
    },
    connect: spies.connect,
    logout: spies.logout,
    close: spies.close,
    on: (event: string, listener: (...a: unknown[]) => void) => {
      handlers.set(event, listener);
      return client;
    },
    list: spies.list,
    status: spies.status,
    getMailboxLock: async (path: string, options?: { readOnly?: boolean }) => {
      locks.push({ path, readOnly: options?.readOnly });
      mailbox = { path, delimiter: '/', flags: new Set(), uidValidity: init.uidValidity ?? 123n } as never;
      return {
        path,
        release: () => {
          released.push(path);
        },
      };
    },
    search: spies.search,
    fetch: spies.fetch,
    fetchOne: spies.fetchOne,
    messageFlagsAdd: spies.messageFlagsAdd,
    messageFlagsRemove: spies.messageFlagsRemove,
    messageMove: spies.messageMove,
    append: spies.append,
    // never part of the interface; present so a stray call would be recorded
    messageDelete: spies.messageDelete,
    mailboxDelete: spies.mailboxDelete,
    expunge: spies.expunge,
  } as unknown as ImapClientLike;
  return { client, usable, locks, released, spies, handlers };
}

function neverDeleted(m: Mock): void {
  expect(m.spies.messageDelete).not.toHaveBeenCalled();
  expect(m.spies.mailboxDelete).not.toHaveBeenCalled();
  expect(m.spies.expunge).not.toHaveBeenCalled();
}

const ENDPOINT = { host: 'imap.example.test', port: 993, security: 'tls' } as const;

function backend(
  m: Mock | Mock[],
  extra: Partial<ConstructorParameters<typeof ImapBackend>[0]> = {},
): { b: ImapBackend; factory: ReturnType<typeof vi.fn>; options: ImapFlowOptions[] } {
  const queue = Array.isArray(m) ? [...m] : null;
  const options: ImapFlowOptions[] = [];
  const factory = vi.fn((o: ImapFlowOptions) => {
    options.push(o);
    const next = queue ? queue.shift() : (m as Mock);
    if (!next) throw new Error('no more mock clients');
    return next.client;
  });
  const b = new ImapBackend({
    accountId: 'work',
    endpoint: ENDPOINT,
    username: 'user@example.test',
    getPassword: async () => 'not-a-real-password',
    insecureTls: false,
    clientFactory: factory,
    sleep: async () => undefined,
    ...extra,
  });
  return { b, factory, options };
}

describe('ImapBackend connection', () => {
  it('connects lazily and reuses a single connection', async () => {
    const m = makeMock();
    const { b, factory } = backend(m);
    expect(factory).not.toHaveBeenCalled();
    await b.capabilities();
    await b.capabilities();
    await b.folderStatus('INBOX');
    expect(factory).toHaveBeenCalledTimes(1);
    expect(m.spies.connect).toHaveBeenCalledTimes(1);
    await b.close();
  });

  it('uses implicit TLS with certificate validation and SNI for security "tls"', async () => {
    const m = makeMock();
    const { b, options } = backend(m);
    await b.capabilities();
    expect(options[0]).toMatchObject({
      host: 'imap.example.test',
      port: 993,
      secure: true,
      servername: 'imap.example.test',
      auth: { user: 'user@example.test', pass: 'not-a-real-password' },
      tls: { rejectUnauthorized: true, servername: 'imap.example.test' },
    });
    expect(options[0]?.doSTARTTLS).toBeUndefined();
    await b.close();
  });

  it('REQUIRES STARTTLS for security "starttls" (secure false + doSTARTTLS true)', async () => {
    const m = makeMock();
    const { b, options } = backend(m, {
      endpoint: { host: 'imap.example.test', port: 143, security: 'starttls' },
    });
    await b.capabilities();
    expect(options[0]).toMatchObject({ secure: false, doSTARTTLS: true, port: 143 });
    await b.close();
  });

  it('only relaxes certificate checks with insecureTls', async () => {
    const m = makeMock();
    const { b, options } = backend(m, { insecureTls: true });
    await b.capabilities();
    expect(options[0]?.tls).toMatchObject({ rejectUnauthorized: false });
    await b.close();
  });

  it('never gives imapflow a stdout-bound or debug-traffic logger', async () => {
    const m = makeMock();
    const { b, options } = backend(m);
    await b.capabilities();
    const logger = options[0]?.logger;
    expect(logger).not.toBe(true);
    if (logger) {
      const stdout = vi.spyOn(process.stdout, 'write');
      logger.debug({ msg: 'C: LOGIN secret' });
      logger.info({ msg: 'x' });
      expect(stdout).not.toHaveBeenCalled();
      stdout.mockRestore();
    }
    await b.close();
  });

  it('retries transient connection failures with exponential backoff', async () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const bad1 = makeMock({ connect: async () => Promise.reject(refused) });
    const bad2 = makeMock({ connect: async () => Promise.reject(refused) });
    const good = makeMock();
    const sleep = vi.fn(async (_ms: number) => undefined);
    const { b, factory } = backend([bad1, bad2, good], { sleep, backoffBaseMs: 100 });
    await expect(b.capabilities()).resolves.toContain('MOVE');
    expect(factory).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([100, 200]);
    expect(bad1.spies.close).toHaveBeenCalled();
    await b.close();
  });

  it('gives up after 3 attempts with a classified error', async () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const mocks = [1, 2, 3].map(() => makeMock({ connect: async () => Promise.reject(refused) }));
    const { b, factory } = backend(mocks);
    await expect(b.capabilities()).rejects.toMatchObject({ category: 'connection_refused' });
    expect(factory).toHaveBeenCalledTimes(3);
  });

  it('does NOT retry authentication failures (avoids lock-outs)', async () => {
    const authErr = Object.assign(new Error('Command failed'), {
      authenticationFailed: true,
      response: 'a1 NO [AUTHENTICATIONFAILED] Invalid credentials',
    });
    const m = makeMock({ connect: async () => Promise.reject(authErr) });
    const { b, factory } = backend([m, makeMock(), makeMock()]);
    await expect(b.capabilities()).rejects.toMatchObject({ category: 'auth_failed' });
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it('reconnects when the connection is no longer usable', async () => {
    const first = makeMock();
    const second = makeMock();
    const { b, factory } = backend([first, second]);
    await b.capabilities();
    first.usable.value = false;
    await b.capabilities();
    expect(factory).toHaveBeenCalledTimes(2);
    await b.close();
  });

  it('forgets the client when imapflow emits error/close', async () => {
    const first = makeMock();
    const second = makeMock();
    const { b, factory } = backend([first, second]);
    await b.capabilities();
    first.handlers.get('close')?.();
    await b.capabilities();
    expect(factory).toHaveBeenCalledTimes(2);
    first.handlers.get('error')?.(new Error('boom'));
    await b.close();
  });

  it('close() logs out; without a connection it is a no-op', async () => {
    const m = makeMock();
    const { b } = backend(m);
    await b.close();
    expect(m.spies.logout).not.toHaveBeenCalled();
    await b.capabilities();
    await b.close();
    expect(m.spies.logout).toHaveBeenCalledTimes(1);
  });

  it('close() falls back to a hard close when logout fails', async () => {
    const m = makeMock();
    m.spies.logout.mockRejectedValueOnce(new Error('socket gone'));
    const { b } = backend(m);
    await b.capabilities();
    await b.close();
    expect(m.spies.close).toHaveBeenCalled();
  });
});

describe('ImapBackend idle timeout', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('logs out after 60 s of inactivity and reconnects lazily afterwards', async () => {
    const first = makeMock();
    const second = makeMock();
    const { b, factory } = backend([first, second]);
    await b.capabilities();
    await vi.advanceTimersByTimeAsync(59_000);
    expect(first.spies.logout).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(first.spies.logout).toHaveBeenCalledTimes(1);
    await b.capabilities();
    expect(factory).toHaveBeenCalledTimes(2);
    await b.close();
  });

  it('every operation restarts the idle countdown', async () => {
    const m = makeMock();
    const { b } = backend(m, { idleTimeoutMs: 1000 });
    await b.capabilities();
    await vi.advanceTimersByTimeAsync(800);
    await b.capabilities();
    await vi.advanceTimersByTimeAsync(800);
    expect(m.spies.logout).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    expect(m.spies.logout).toHaveBeenCalledTimes(1);
  });

  it('never closes while an operation is in flight', async () => {
    let finish: (v: false | undefined) => void = () => undefined;
    const m = makeMock();
    m.spies.search.mockImplementation(() => new Promise((r) => (finish = r as typeof finish)));
    const { b } = backend(m, { idleTimeoutMs: 1000 });
    const pending = b.search('INBOX', {});
    await vi.advanceTimersByTimeAsync(5000);
    expect(m.spies.logout).not.toHaveBeenCalled();
    finish(undefined);
    await expect(pending).rejects.toBeInstanceOf(MpwError);
    await b.close();
  });
});

describe('ImapBackend reading is read-only and never sets \\Seen', () => {
  it('fetchSource uses a readOnly lock, a partial source fetch and no flag commands', async () => {
    const m = makeMock({
      fetchOne: () => msg(7, { source: Buffer.from('Subject: hi\r\n\r\nbody'), size: 19 }),
    });
    const { b } = backend(m);
    const res = await b.fetchSource('INBOX', 7, 1000);
    expect(m.locks).toEqual([{ path: 'INBOX', readOnly: true }]);
    expect(m.released).toEqual(['INBOX']);
    expect(m.spies.fetchOne).toHaveBeenCalledWith(
      '7',
      { uid: true, size: true, source: { start: 0, maxLength: 1000 } },
      { uid: true },
    );
    expect(res).toMatchObject({ uidValidity: 123, truncated: false, size: 19 });
    expect(res.source.toString()).toBe('Subject: hi\r\n\r\nbody');
    expect(m.spies.messageFlagsAdd).not.toHaveBeenCalled();
    expect(m.spies.messageFlagsRemove).not.toHaveBeenCalled();
    neverDeleted(m);
    await b.close();
  });

  it('flags truncated sources and never returns more than maxBytes', async () => {
    const m = makeMock({ fetchOne: () => msg(7, { source: Buffer.alloc(10, 97), size: 5000 }) });
    const { b } = backend(m);
    const res = await b.fetchSource('INBOX', 7, 10);
    expect(res.truncated).toBe(true);
    expect(res.size).toBe(5000);
    expect(res.source.length).toBe(10);
    await b.close();
  });

  it('a zero maxBytes only asks for the size (imapflow treats maxLength 0 as unlimited)', async () => {
    const m = makeMock({ fetchOne: () => msg(7, { size: 123 }) });
    const { b } = backend(m);
    const res = await b.fetchSource('INBOX', 7, 0);
    expect(m.spies.fetchOne.mock.calls[0]?.[1]).toEqual({ uid: true, size: true });
    expect(res).toMatchObject({ truncated: true, size: 123 });
    expect(res.source.length).toBe(0);
    await b.close();
  });

  it('missing message -> not_found, and the lock is released', async () => {
    const m = makeMock({ fetchOne: () => false });
    const { b } = backend(m);
    await expect(b.fetchSource('INBOX', 9, 100)).rejects.toMatchObject({ category: 'not_found' });
    expect(m.released).toEqual(['INBOX']);
    await b.close();
  });

  it('search and fetchEnvelopes use readOnly locks', async () => {
    const m = makeMock({ messages: [msg(1, { envelope: { subject: 's' }, flags: new Set(), size: 1 })] });
    const { b } = backend(m);
    await b.search('INBOX', { subject: 'abc' });
    await b.fetchEnvelopes('Archive', [1]);
    expect(m.locks).toEqual([
      { path: 'INBOX', readOnly: true },
      { path: 'Archive', readOnly: true },
    ]);
    expect(m.released).toEqual(['INBOX', 'Archive']);
    await b.close();
  });

  it('write operations use read-write locks', async () => {
    const m = makeMock();
    const { b } = backend(m);
    await b.addFlags('INBOX', [1, 2, 3, 7], ['\\Seen']);
    await b.removeFlags('INBOX', [1], ['\\Flagged']);
    await b.move('INBOX', [1], 'Trash');
    expect(m.locks.every((l) => l.readOnly === false)).toBe(true);
    expect(m.released).toHaveLength(3);
    expect(m.spies.messageFlagsAdd).toHaveBeenCalledWith('1:3,7', ['\\Seen'], { uid: true });
    expect(m.spies.messageFlagsRemove).toHaveBeenCalledWith('1', ['\\Flagged'], { uid: true });
    expect(m.spies.messageMove).toHaveBeenCalledWith('1', 'Trash', { uid: true });
    neverDeleted(m);
    await b.close();
  });
});

describe('ImapBackend search', () => {
  it('maps criteria and returns uids newest first', async () => {
    const m = makeMock({ searchResults: () => [3, 1, 2, 2] });
    const { b } = backend(m);
    const since = new Date('2026-11-01T00:00:00Z');
    const before = new Date('2026-12-01T00:00:00Z');
    const res = await b.search('INBOX', {
      from: 'alice',
      to: 'bob',
      subject: 'report',
      text: 'hello',
      since,
      before,
      seen: false,
      flagged: true,
    });
    expect(res).toEqual({ uidValidity: 123, uids: [3, 2, 1], clientSideFilter: false });
    expect(m.spies.search).toHaveBeenCalledWith(
      {
        from: 'alice',
        to: 'bob',
        subject: 'report',
        text: 'hello',
        since,
        before,
        seen: false,
        flagged: true,
      },
      { uid: true },
    );
    await b.close();
  });

  it('an empty criteria object searches everything', async () => {
    const m = makeMock({ searchResults: () => [] });
    const { b } = backend(m);
    expect((await b.search('INBOX', {})).uids).toEqual([]);
    expect(m.spies.search.mock.calls[0]?.[0]).toEqual({});
    await b.close();
  });

  it('falls back to client-side filtering when the server rejects a UTF-8 search', async () => {
    const m = makeMock({
      searchResults: (q) => (q.subject !== undefined ? false : [10, 11, 12, 13]),
      messages: [
        msg(13, { envelope: { subject: 'Nic', from: [{ address: 'a@example.test' }] } }),
        msg(12, { envelope: { subject: 'Faktura za ŘÍJEN', from: [{ address: 'b@example.test' }] } }),
        msg(11, { envelope: { subject: 'Re: faktura za říjen', from: [{ address: 'c@example.test' }] } }),
        msg(10, { envelope: { subject: 'Faktura za listopad', from: [{ address: 'd@example.test' }] } }),
      ],
    });
    const { b } = backend(m);
    const res = await b.search('INBOX', { subject: 'říjen', seen: false });
    expect(res).toEqual({ uidValidity: 123, uids: [12, 11], clientSideFilter: true });
    // second search: non-ASCII criterion removed, ascii-safe ones kept
    expect(m.spies.search.mock.calls[1]?.[0]).toEqual({ seen: false });
    expect(m.spies.fetch).toHaveBeenCalledTimes(1);
    expect(m.spies.fetch.mock.calls[0]?.[0]).toBe('10:13');
    expect(m.spies.fetch.mock.calls[0]?.[1]).toEqual({ uid: true, envelope: true });
    expect(m.locks).toEqual([{ path: 'INBOX', readOnly: true }]);
    await b.close();
  });

  it('falls back when the server answers BADCHARSET/BAD by throwing', async () => {
    const bad = Object.assign(new Error('Command failed'), { responseStatus: 'BAD' });
    const m = makeMock({
      searchResults: (q) => (q.from !== undefined ? bad : [5]),
      messages: [msg(5, { envelope: { from: [{ name: 'Josef Novák', address: 'josef@example.test' }] } })],
    });
    const { b } = backend(m);
    const res = await b.search('INBOX', { from: 'Novák' });
    expect(res).toEqual({ uidValidity: 123, uids: [5], clientSideFilter: true });
    await b.close();
  });

  it('only scans the newest 500 messages in the fallback', async () => {
    const all = Array.from({ length: 800 }, (_, i) => i + 1);
    const m = makeMock({
      searchResults: (q) => (q.text !== undefined ? false : all),
      messages: [],
    });
    const { b } = backend(m);
    const res = await b.search('INBOX', { text: 'žába' });
    expect(res).toMatchObject({ uids: [], clientSideFilter: true });
    expect(m.spies.fetch.mock.calls[0]?.[0]).toBe('301:800');
    await b.close();
  });

  it('matches text client-side against subject, from, to and cc', async () => {
    const m = makeMock({
      searchResults: (q) => (q.text !== undefined ? false : [1, 2]),
      messages: [
        msg(2, { envelope: { subject: 'x', cc: [{ name: 'Žaneta', address: 'z@example.test' }] } }),
        msg(1, { envelope: { subject: 'y' } }),
      ],
    });
    const { b } = backend(m);
    expect((await b.search('INBOX', { text: 'žaneta' })).uids).toEqual([2]);
    await b.close();
  });

  it('does not fall back for ASCII criteria; a refused search is an error', async () => {
    const m = makeMock({ searchResults: () => false });
    const { b } = backend(m);
    await expect(b.search('INBOX', { subject: 'plain' })).rejects.toBeInstanceOf(MpwError);
    expect(m.spies.fetch).not.toHaveBeenCalled();
    expect(m.released).toEqual(['INBOX']);
    await b.close();
  });

  it('propagates connection-level search errors instead of falling back', async () => {
    const m = makeMock({
      searchResults: () => Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT' }),
    });
    const { b } = backend(m);
    await expect(b.search('INBOX', { subject: 'říjen' })).rejects.toMatchObject({ category: 'timeout' });
    await b.close();
  });
});

describe('ImapBackend envelopes, folders, status', () => {
  it('maps envelopes (addresses, flags, ISO date, attachments) and keeps the requested order', async () => {
    const m = makeMock({
      messages: [
        msg(1, {
          envelope: {
            subject: 'Plain',
            messageId: '<a@example.test>',
            date: new Date('2026-11-02T10:00:00Z'),
            from: [{ name: 'Alice', address: 'alice@example.test' }],
            to: [{ address: 'user@example.test' }, { name: 'group;' }],
          },
          flags: new Set(['\\Seen']),
          size: 1234,
          bodyStructure: { type: 'text/plain' },
        }),
        msg(2, {
          envelope: { subject: 'Att', inReplyTo: '<a@example.test>', date: '2026-11-03T10:00:00Z' },
          flags: new Set(),
          size: 99,
          bodyStructure: {
            type: 'multipart/mixed',
            childNodes: [
              { type: 'text/plain' },
              {
                type: 'application/pdf',
                disposition: 'attachment',
                dispositionParameters: { filename: 'a.pdf' },
              },
            ],
          },
        }),
      ],
    });
    const { b } = backend(m);
    const res = await b.fetchEnvelopes('INBOX', [2, 1]);
    expect(res.map((e) => e.uid)).toEqual([2, 1]);
    expect(res[1]).toEqual({
      uid: 1,
      uidValidity: 123,
      folder: 'INBOX',
      messageId: '<a@example.test>',
      from: [{ name: 'Alice', address: 'alice@example.test' }],
      to: [{ address: 'user@example.test' }],
      cc: [],
      replyTo: [],
      subject: 'Plain',
      date: '2026-11-02T10:00:00.000Z',
      flags: ['\\Seen'],
      size: 1234,
      hasAttachments: false,
    });
    expect(res[0]).toMatchObject({
      inReplyTo: '<a@example.test>',
      hasAttachments: true,
      date: '2026-11-03T10:00:00.000Z',
    });
    expect(m.spies.fetch.mock.calls[0]?.[2]).toEqual({ uid: true });
    expect(await b.fetchEnvelopes('INBOX', [])).toEqual([]);
    await b.close();
  });

  it('lists folders as FolderInfo', async () => {
    const m = makeMock();
    m.spies.list.mockResolvedValue([
      {
        path: 'INBOX.Koncepty',
        pathAsListed: 'INBOX.Koncepty',
        name: 'Koncepty',
        delimiter: '.',
        parent: ['INBOX'],
        parentPath: 'INBOX',
        flags: new Set(['\\HasNoChildren', '\\Drafts']),
        specialUse: '\\Drafts',
        listed: true,
        subscribed: true,
      },
      {
        path: 'INBOX',
        pathAsListed: 'INBOX',
        name: 'INBOX',
        delimiter: '.',
        parent: [],
        parentPath: '',
        flags: new Set(),
        listed: true,
        subscribed: false,
      },
    ]);
    const { b } = backend(m);
    expect(await b.listFolders()).toEqual([
      {
        path: 'INBOX.Koncepty',
        name: 'Koncepty',
        delimiter: '.',
        flags: ['\\HasNoChildren', '\\Drafts'],
        subscribed: true,
        specialUse: '\\Drafts',
      },
      { path: 'INBOX', name: 'INBOX', delimiter: '.', flags: [], subscribed: false },
    ]);
    await b.close();
  });

  it('reports folder status and capabilities', async () => {
    const m = makeMock({ capabilities: ['IMAP4REV1', 'SPECIAL-USE', 'MOVE'] });
    const { b } = backend(m);
    expect(await b.folderStatus('INBOX')).toEqual({
      path: 'INBOX',
      messages: 10,
      unseen: 3,
      uidValidity: 777,
    });
    expect(await b.capabilities()).toEqual(['IMAP4REV1', 'SPECIAL-USE', 'MOVE']);
    m.spies.status.mockResolvedValueOnce(false);
    await expect(b.folderStatus('Nope')).rejects.toMatchObject({ category: 'not_found' });
    await b.close();
  });

  it('maps a missing mailbox to not_found', async () => {
    const m = makeMock();
    const missing = Object.assign(new Error('Command failed'), {
      responseStatus: 'NO',
      mailboxMissing: true,
    });
    m.client.getMailboxLock = async () => {
      throw missing;
    };
    const { b } = backend(m);
    await expect(b.fetchSource('Nope', 1, 10)).rejects.toMatchObject({ category: 'not_found' });
    await b.close();
  });
});

describe('ImapBackend writes', () => {
  it('refuses the \\Deleted flag before touching the server', async () => {
    const m = makeMock();
    const { b, factory } = backend(m);
    await expect(b.addFlags('INBOX', [1], ['\\Seen', '\\DELETED'])).rejects.toMatchObject({
      category: 'permission_denied',
    });
    expect(factory).not.toHaveBeenCalled();
  });

  it('refuses to move on servers without MOVE (imapflow would COPY + EXPUNGE)', async () => {
    const m = makeMock({ capabilities: ['IMAP4REV1'] });
    const { b } = backend(m);
    await expect(b.move('INBOX', [1], 'Trash')).rejects.toMatchObject({ category: 'unsupported' });
    expect(m.spies.messageMove).not.toHaveBeenCalled();
    expect(m.released).toEqual(['INBOX']);
    neverDeleted(m);
    await b.close();
  });

  it('turns a refused move into an error', async () => {
    const m = makeMock();
    m.spies.messageMove.mockResolvedValueOnce(false);
    const { b } = backend(m);
    await expect(b.move('INBOX', [1], 'Trash')).rejects.toBeInstanceOf(MpwError);
    await b.close();
  });

  it('appends messages and returns the uid when the server reports one', async () => {
    const m = makeMock();
    const { b } = backend(m);
    expect(await b.append('Drafts', Buffer.from('Subject: x\r\n\r\ny'), ['\\Draft', '\\Seen'])).toEqual({
      uid: 42,
    });
    expect(m.spies.append).toHaveBeenCalledWith('Drafts', expect.any(Buffer), ['\\Draft', '\\Seen']);
    m.spies.append.mockResolvedValueOnce({});
    expect(await b.append('Drafts', 'x', [])).toEqual({});
    m.spies.append.mockResolvedValueOnce(false);
    await expect(b.append('Drafts', 'x', [])).rejects.toBeInstanceOf(MpwError);
    await b.close();
  });

  it('empty uid or flag lists are no-ops that do not connect', async () => {
    const m = makeMock();
    const { b, factory } = backend(m);
    await b.addFlags('INBOX', [], ['\\Seen']);
    await b.removeFlags('INBOX', [1], []);
    await b.move('INBOX', [], 'Trash');
    expect(factory).not.toHaveBeenCalled();
  });

  it('neither the backend nor its interface exposes any delete/expunge method', () => {
    const names = Object.getOwnPropertyNames(ImapBackend.prototype);
    expect(names.filter((n) => /expunge|delete|purge/i.test(n))).toEqual([]);
  });
});

describe('toUidSet', () => {
  it('compresses consecutive uids into ranges', () => {
    expect(toUidSet([5, 1, 2, 3, 9, 8, 3])).toBe('1:3,5,8:9');
    expect(toUidSet([7])).toBe('7');
    expect(toUidSet([])).toBe('');
  });
});
