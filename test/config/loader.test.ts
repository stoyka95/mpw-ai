import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/loader.js';
import { DEFAULT_LIMITS } from '../../src/config/schema.js';
import { MpwError } from '../../src/errors.js';

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'mpw-loader-'));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeConfig(name: string, content: unknown): string {
  const file = path.join(dir, name);
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  return file;
}

async function failure(env: NodeJS.ProcessEnv): Promise<MpwError> {
  try {
    await loadConfig(env);
  } catch (err) {
    expect(err).toBeInstanceOf(MpwError);
    return err as MpwError;
  }
  throw new Error('expected loadConfig to reject');
}

describe('loadConfig: env mode', () => {
  it('builds a single "default" account with passwordEnv MPW_PASSWORD', async () => {
    const cfg = await loadConfig({ MPW_EMAIL: 'user@example.test' });
    expect(cfg.source).toBe('env');
    expect(cfg.path).toBeUndefined();
    expect(Object.keys(cfg.accounts)).toEqual(['default']);
    const a = cfg.accounts['default'];
    expect(a?.email).toBe('user@example.test');
    expect(a?.auth).toEqual({ passwordEnv: 'MPW_PASSWORD' });
    expect(a?.permissions).toEqual(['read']);
    expect(a?.folders).toEqual({ allow: ['*'], deny: [] });
    expect(a?.insecureTls).toBe(false);
    expect(cfg.limits).toEqual(DEFAULT_LIMITS);
  });

  it('MPW_PASSWORD_COMMAND wins over MPW_PASSWORD and is stored verbatim', async () => {
    const cfg = await loadConfig({
      MPW_EMAIL: 'user@example.test',
      MPW_PASSWORD: 'not-a-real-password',
      MPW_PASSWORD_COMMAND: 'pass show "mail/work"',
    });
    expect(cfg.accounts['default']?.auth).toEqual({ passwordCommand: 'pass show "mail/work"' });
  });

  it('reads provider, host/port overrides and infers security from the port', async () => {
    const cfg = await loadConfig({
      MPW_EMAIL: 'user@example.test',
      MPW_PROVIDER: 'Hukot',
      MPW_IMAP_HOST: 'imap.example.test',
      MPW_IMAP_PORT: '143',
      MPW_SMTP_HOST: 'smtp.example.test',
      MPW_SMTP_PORT: '465',
      MPW_USERNAME: 'user',
    });
    const a = cfg.accounts['default'];
    expect(a?.provider).toBe('hukot');
    expect(a?.username).toBe('user');
    expect(a?.imap).toEqual({ host: 'imap.example.test', port: 143, security: 'starttls' });
    expect(a?.smtp).toEqual({ host: 'smtp.example.test', port: 465, security: 'tls' });
  });

  it('leaves security unset for an unusual port', async () => {
    const cfg = await loadConfig({
      MPW_EMAIL: 'user@example.test',
      MPW_IMAP_HOST: 'h.example.test',
      MPW_IMAP_PORT: '1993',
    });
    expect(cfg.accounts['default']?.imap).toEqual({ host: 'h.example.test', port: 1993 });
  });

  it('parses MPW_PERMISSIONS, always including read, canonical order', async () => {
    const cfg = await loadConfig({ MPW_EMAIL: 'user@example.test', MPW_PERMISSIONS: ' send , Draft,draft' });
    expect(cfg.accounts['default']?.permissions).toEqual(['read', 'draft', 'send']);
  });

  it('rejects unknown permissions with MpwError(config)', async () => {
    const err = await failure({ MPW_EMAIL: 'user@example.test', MPW_PERMISSIONS: 'read,delete' });
    expect(err.category).toBe('config');
    expect(err.message).toContain('delete');
    expect(err.hint).toContain('trash');
  });

  it('rejects an invalid port and an invalid e-mail address', async () => {
    const port = await failure({ MPW_EMAIL: 'user@example.test', MPW_IMAP_PORT: '99999' });
    expect(port.category).toBe('config');
    expect(port.message).toContain('MPW_IMAP_PORT');
    const mail = await failure({ MPW_EMAIL: 'not-an-address' });
    expect(mail.category).toBe('config');
    expect(mail.message).toContain('accounts.default.email');
  });

  it('ignores blank variables and does not read the config file in env mode', async () => {
    const cfg = await loadConfig({
      MPW_EMAIL: 'user@example.test',
      MPW_PROVIDER: '  ',
      MPW_CONFIG: path.join(dir, 'does-not-exist.json'),
    });
    expect(cfg.accounts['default']?.provider).toBeUndefined();
  });

  it('a blank MPW_EMAIL falls back to file mode', async () => {
    const err = await failure({ MPW_EMAIL: '  ', MPW_CONFIG: path.join(dir, 'nope.json') });
    expect(err.message).toContain('not found');
  });
});

describe('loadConfig: file mode', () => {
  it('loads a valid file and reports its path', async () => {
    const file = writeConfig('ok.json', {
      accounts: {
        work: {
          email: 'me@example.test',
          provider: 'hukot',
          auth: { passwordEnv: 'MPW_WORK_PASSWORD' },
          permissions: ['draft'],
          folders: { deny: ['Spam'] },
        },
      },
      limits: { searchMax: 10 },
    });
    const cfg = await loadConfig({ MPW_CONFIG: file });
    expect(cfg.source).toBe('file');
    expect(cfg.path).toBe(file);
    expect(cfg.accounts['work']?.permissions).toEqual(['read', 'draft']);
    expect(cfg.accounts['work']?.folders).toEqual({ allow: ['*'], deny: ['Spam'] });
    expect(cfg.limits.searchMax).toBe(10);
    expect(cfg.limits.sendPerHour).toBe(DEFAULT_LIMITS.sendPerHour);
  });

  it('accepts a UTF-8 BOM', async () => {
    const file = writeConfig(
      'bom.json',
      '\uFEFF' + JSON.stringify({ accounts: { a: { email: 'a@example.test', auth: { passwordEnv: 'X' } } } }),
    );
    const cfg = await loadConfig({ MPW_CONFIG: file });
    expect(Object.keys(cfg.accounts)).toEqual(['a']);
  });

  it('missing file -> MpwError(config) with an init hint', async () => {
    const err = await failure({ MPW_CONFIG: path.join(dir, 'missing.json') });
    expect(err.category).toBe('config');
    expect(err.message).toContain('missing.json');
    expect(err.hint).toContain('mpw-ai init');
  });

  it('unreadable path (a directory) -> MpwError(config)', async () => {
    const err = await failure({ MPW_CONFIG: dir });
    expect(err.category).toBe('config');
    expect(err.message).toContain('Cannot read config file');
  });

  it('invalid JSON -> MpwError(config)', async () => {
    const err = await failure({ MPW_CONFIG: writeConfig('bad.json', '{ nope') });
    expect(err.category).toBe('config');
    expect(err.message).toContain('not valid JSON');
  });

  it('JSON errors name the file and line but never echo file content (L9)', async () => {
    const file = writeConfig(
      'bad-secret.json',
      '{\n  "accounts": {\n    "work": { "email": "user@example.test", "auth": { "passwordEnv": "X" },\n  SECRET-CONTENT-not-a-real-password }\n  }\n}',
    );
    const err = await failure({ MPW_CONFIG: file });
    expect(err.category).toBe('config');
    expect(err.message).toBe(`config file is not valid JSON at ${file} (line 4)`);
    expect(err.message).not.toContain('SECRET-CONTENT');
    expect(err.message).not.toContain('not-a-real-password');
    expect(JSON.stringify(err.cause ?? '')).not.toContain('SECRET-CONTENT');
    expect(err.cause).toBeUndefined();
  });

  it('JSON errors in a file with a BOM or a truncated document still report a line only', async () => {
    const file = writeConfig('trunc.json', '\uFEFF{\n"accounts": {');
    const err = await failure({ MPW_CONFIG: file });
    expect(err.message).toMatch(/^config file is not valid JSON at .+( \(line \d+\))?$/);
    expect(err.message).not.toContain('accounts');
  });

  it('rejects insecureTls without imap.host in a config file (M5)', async () => {
    const file = writeConfig('insecure.json', {
      accounts: {
        work: { email: 'user@example.test', auth: { passwordEnv: 'X' }, insecureTls: true },
      },
    });
    const err = await failure({ MPW_CONFIG: file });
    expect(err.message).toContain('insecureTls');
    expect(err.message).toContain('imap.host');
  });

  it('there is no MPW_INSECURE_TLS: the env variable is ignored (M5)', async () => {
    const cfg = await loadConfig({ MPW_EMAIL: 'user@example.test', MPW_INSECURE_TLS: 'true' });
    expect(cfg.accounts['default']?.insecureTls).toBe(false);
  });

  it('MPW_TRUSTED_AUTHSERV_IDS fills trustedAuthservIds', async () => {
    const cfg = await loadConfig({
      MPW_EMAIL: 'user@example.test',
      MPW_TRUSTED_AUTHSERV_IDS: ' MX.Example.Test , other.test ,',
    });
    expect(cfg.accounts['default']?.trustedAuthservIds).toEqual(['mx.example.test', 'other.test']);
    const err = await failure({ MPW_EMAIL: 'user@example.test', MPW_TRUSTED_AUTHSERV_IDS: 'bad host!' });
    expect(err.message).toContain('trustedAuthservIds');
  });

  it('MPW_FOLDER_* env vars fill folders.special', async () => {
    const cfg = await loadConfig({
      MPW_EMAIL: 'user@example.test',
      MPW_FOLDER_SENT: ' Odeslane ',
      MPW_FOLDER_TRASH: 'Kos',
      MPW_FOLDER_DRAFTS: 'Koncepty',
      MPW_FOLDER_JUNK: 'Spam',
      MPW_FOLDER_ARCHIVE: 'Archive',
    });
    const folders = cfg.accounts['default']?.folders;
    expect(folders?.special).toEqual({
      drafts: 'Koncepty',
      sent: 'Odeslane',
      trash: 'Kos',
      junk: 'Spam',
      archive: 'Archive',
    });
    expect(folders?.allow).toEqual(['*']);
    const none = await loadConfig({ MPW_EMAIL: 'user@example.test' });
    expect(none.accounts['default']?.folders.special).toBeUndefined();
  });

  it('lists every schema issue with its path', async () => {
    const file = writeConfig('issues.json', {
      accounts: {
        work: { email: 'me@example.test', auth: {}, permisions: ['read'] },
        home: { email: 'nope', auth: { passwordEnv: 'X' } },
      },
    });
    const err = await failure({ MPW_CONFIG: file });
    expect(err.category).toBe('config');
    const lines = err.message.split('\n');
    expect(lines.some((l) => l.startsWith('accounts.work.auth: '))).toBe(true);
    expect(lines.some((l) => l.startsWith('accounts.home.email: '))).toBe(true);
    expect(err.message).toContain('permisions');
  });

  it('rejects a plain-text password with the explanatory message', async () => {
    const file = writeConfig('pw.json', {
      accounts: {
        work: { email: 'me@example.test', auth: { passwordEnv: 'X', password: 'not-a-real-password' } },
      },
    });
    const err = await failure({ MPW_CONFIG: file });
    expect(err.message).toContain('Plain-text passwords are not supported in config files');
    expect(err.message).toContain('accounts.work.auth.password');
    expect(err.message).not.toContain('not-a-real-password');
  });

  it('rejects an empty accounts object', async () => {
    const err = await failure({ MPW_CONFIG: writeConfig('empty.json', { accounts: {} }) });
    expect(err.message).toContain('At least one account');
  });
});
