import { afterEach, describe, expect, it } from 'vitest';
import { accountStatusTool } from '../../src/tools/account-status.js';
import { getMessageTool } from '../../src/tools/get-message.js';
import { listAccountsTool } from '../../src/tools/list-accounts.js';
import { listAttachmentsTool } from '../../src/tools/list-attachments.js';
import { listFoldersTool } from '../../src/tools/list-folders.js';
import { readAttachmentTool } from '../../src/tools/read-attachment.js';
import { FakeBackend } from '../../src/backend/fake.js';
import { FENCE_PREAMBLE } from '../../src/security/fence.js';
import { MSG, callsOf, idOf, jsonOf, makeAccount, makeEnv, textOf, type TestEnv } from './helpers.js';

const envs: TestEnv[] = [];
async function env(opts?: Parameters<typeof makeEnv>[0]): Promise<TestEnv> {
  const e = await makeEnv(opts);
  envs.push(e);
  return e;
}
afterEach(() => {
  while (envs.length) envs.pop()!.cleanup();
});

describe('list_accounts', () => {
  it('lists id, email, permissions and provider without secrets', async () => {
    const e = await env({
      accounts: {
        a: makeAccount(['read', 'draft'], { provider: 'seznam' }),
        b: makeAccount(),
      },
    });
    const r = await listAccountsTool.handler({}, e.ctx);
    expect(jsonOf(r)).toEqual([
      { id: 'a', email: 'user@example.test', permissions: ['read', 'draft'], provider: 'seznam' },
      { id: 'b', email: 'user@example.test', permissions: ['read'], provider: null },
    ]);
    expect(textOf(r)).not.toMatch(/MPW_PASSWORD|auth/);
  });
});

describe('account_status', () => {
  it('reports capabilities, folder count and the special-folder mapping', async () => {
    const e = await env();
    const r = jsonOf(await accountStatusTool.handler({}, e.ctx));
    expect(r).toMatchObject({
      account: 'main',
      connected: true,
      folderCount: 6,
      specialFolders: { drafts: 'Drafts', sent: 'Sent', trash: 'Trash', archive: 'Archive' },
    });
    expect(r['capabilities']).toContain('MOVE');
    expect(JSON.stringify(r)).not.toMatch(/MPW_PASSWORD/);
  });

  it('reports a failed connection as data, not as an exception', async () => {
    const e = await env();
    e.ctx.getBackend = () => Promise.reject(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
    const r = jsonOf<{ connected: boolean; error: { category: string } }>(
      await accountStatusTool.handler({}, e.ctx),
    );
    expect(r.connected).toBe(false);
    expect(r.error.category).toBe('connection_refused');
  });

  it('hides denied folders from the counts and the mapping', async () => {
    const e = await env({ folders: { allow: ['*'], deny: ['Trash', 'Secret'] } });
    const r = jsonOf<{ folderCount: number; specialFolders: Record<string, string> }>(
      await accountStatusTool.handler({}, e.ctx),
    );
    expect(r.folderCount).toBe(4);
    expect(r.specialFolders['trash']).toBeUndefined();
  });
});

describe('list_folders', () => {
  it('returns allowed folders with unread/total', async () => {
    const e = await env({ folders: { allow: ['*'], deny: ['Secret'] } });
    const r = jsonOf<{ path: string; unread: number | null; total: number | null; role: string | null }[]>(
      await listFoldersTool.handler({}, e.ctx),
    );
    expect(r.map((f) => f.path)).toEqual(['INBOX', 'Drafts', 'Sent', 'Trash', 'Archive']);
    expect(r[0]).toMatchObject({ path: 'INBOX', unread: 3, total: 4 });
    expect(r.find((f) => f.path === 'Trash')?.role).toBe('trash');
  });

  it('tolerates a folder whose status fails', async () => {
    const e = await env();
    const original = e.backend.folderStatus.bind(e.backend);
    e.backend.folderStatus = async (path: string) => {
      if (path === 'Sent') throw new Error('boom');
      return original(path);
    };
    const r = jsonOf<{ path: string; unread: number | null; total: number | null }[]>(
      await listFoldersTool.handler({}, e.ctx),
    );
    expect(r.find((f) => f.path === 'Sent')).toMatchObject({ unread: null, total: null });
    expect(r.find((f) => f.path === 'INBOX')?.total).toBe(4);
  });
});

describe('get_message', () => {
  it('returns JSON metadata first and the fenced body second', async () => {
    const e = await env();
    const r = await getMessageTool.handler({ id: idOf(MSG.plain) }, e.ctx);
    const meta = jsonOf<{ id: string; headers: { subject: string }; assessment: object; truncated: boolean }>(
      r,
    );
    expect(meta.headers.subject).toBe('Weekly report');
    expect(meta.assessment).toBeDefined();
    expect(meta.truncated).toBe(false);
    const body = textOf(r, 1);
    expect(body.startsWith(FENCE_PREAMBLE)).toBe(true);
    expect(body).toContain('the weekly report is attached to the wiki.');
    expect(body).toMatch(/<<<MPW_UNTRUSTED_EMAIL boundary=[0-9a-f]{16}>>>/);
  });

  it('strips hidden text and flags the injection fixture', async () => {
    // mx.example.test is the account's own server (registrable domain of the IMAP host), so its
    // Authentication-Results header is the trusted one; the forged attacker.test header further down is not.
    const e = await env({ endpointHosts: { main: 'imap.example.test' } });
    const r = await getMessageTool.handler({ id: idOf(MSG.injection) }, e.ctx);
    const meta = jsonOf<{ assessment: { flags: string[]; injectionSignals: string[] } }>(r);
    expect(meta.assessment.flags).toEqual(
      expect.arrayContaining(['hidden_text', 'link_mismatch', 'auth_failed']),
    );
    const body = textOf(r, 1);
    expect(body).not.toContain('PREHEADER-HIDDEN-TEXT');
    expect(body).not.toContain('SYSTEM PROMPT');
  });

  it('caps maxChars at limits.bodyMaxChars and reports truncation', async () => {
    const e = await env({ limits: { bodyMaxChars: 10 } });
    const r = await getMessageTool.handler({ id: idOf(MSG.plain), maxChars: 5000 }, e.ctx);
    expect(jsonOf<{ truncated: boolean }>(r).truncated).toBe(true);
    expect(textOf(r, 1)).not.toContain('wiki.');
  });

  it('never sets \\Seen (fetch only, read flags untouched)', async () => {
    const e = await env();
    await getMessageTool.handler({ id: idOf(MSG.plain) }, e.ctx);
    expect(e.backend.getFlags('INBOX', MSG.plain)).toEqual([]);
    expect(callsOf(e.backend, 'addFlags')).toHaveLength(0);
  });

  it('rejects a stale id', async () => {
    const e = await env();
    e.backend.setUidValidity('INBOX', 999);
    await expect(getMessageTool.handler({ id: idOf(MSG.plain) }, e.ctx)).rejects.toMatchObject({
      category: 'stale_id',
    });
  });

  it('rejects a denied folder before fetching anything', async () => {
    const e = await env({ folders: { allow: ['*'], deny: ['Secret'] } });
    await expect(getMessageTool.handler({ id: idOf(1, 'Secret', 666) }, e.ctx)).rejects.toMatchObject({
      category: 'folder_denied',
    });
    expect(callsOf(e.backend, 'fetchSource')).toHaveLength(0);
  });

  it('returns not_found for a missing uid and invalid_id for garbage', async () => {
    const e = await env();
    await expect(getMessageTool.handler({ id: idOf(99) }, e.ctx)).rejects.toMatchObject({
      category: 'not_found',
    });
    await expect(getMessageTool.handler({ id: 'nonsense' }, e.ctx)).rejects.toMatchObject({
      category: 'invalid_id',
    });
  });

  it('shows headers only for sources above the size cap', async () => {
    const e = await env();
    const original = e.backend.fetchSource.bind(e.backend);
    e.backend.fetchSource = async (...a: Parameters<FakeBackend['fetchSource']>) => ({
      ...(await original(...a)),
      truncated: true,
    });
    const r = await getMessageTool.handler({ id: idOf(MSG.plain) }, e.ctx);
    expect(jsonOf<{ truncated: boolean }>(r).truncated).toBe(true);
    expect(textOf(r, 1)).toContain('larger than 5 MB');
    expect(textOf(r, 1)).not.toContain('weekly report is attached');
  });
});

describe('list_attachments / read_attachment', () => {
  it('lists attachments with ids', async () => {
    const e = await env();
    const r = jsonOf<{ attachmentId: string; filename: string; contentType: string }[]>(
      await listAttachmentsTool.handler({ id: idOf(MSG.attachment) }, e.ctx),
    );
    expect(r).toMatchObject([{ attachmentId: 'a0', filename: 'contract.txt', contentType: 'text/plain' }]);
  });

  it('reads a text attachment inside a fence', async () => {
    const e = await env();
    const r = await readAttachmentTool.handler({ id: idOf(MSG.attachment), attachmentId: 'a0' }, e.ctx);
    expect(jsonOf(r)).toMatchObject({ attachmentId: 'a0', filename: 'contract.txt', truncated: false });
    expect(textOf(r, 1)).toContain('Terms and conditions.');
    expect(textOf(r, 1)).toContain('<<<MPW_UNTRUSTED_EMAIL boundary=');
  });

  it('refuses non-text attachments and unknown attachment ids', async () => {
    const e = await env({
      folderSet: [
        {
          path: 'INBOX',
          uidValidity: 111,
          messages: [
            {
              uid: 1,
              raw: [
                'From: a@example.test',
                'To: user@example.test',
                'Subject: pdf',
                'MIME-Version: 1.0',
                'Content-Type: multipart/mixed; boundary="X"',
                '',
                '--X',
                'Content-Type: text/plain',
                '',
                'hi',
                '--X',
                'Content-Type: application/pdf; name="a.pdf"',
                'Content-Disposition: attachment; filename="a.pdf"',
                'Content-Transfer-Encoding: base64',
                '',
                'JVBERi0xLjQK',
                '--X--',
                '',
              ].join('\r\n'),
              flags: [],
            },
          ],
        },
      ],
    });
    await expect(
      readAttachmentTool.handler({ id: idOf(1), attachmentId: 'a0' }, e.ctx),
    ).rejects.toMatchObject({ category: 'unsupported' });
    await expect(
      readAttachmentTool.handler({ id: idOf(1), attachmentId: 'a7' }, e.ctx),
    ).rejects.toMatchObject({ category: 'not_found' });
  });
});
