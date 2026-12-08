import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { buildSnippet, runConfigSnippet } from '../../src/cli/config-snippet.js';
import { UsageError } from '../../src/cli/io.js';
import { runInit } from '../../src/cli/init.js';
import { runProviders } from '../../src/cli/providers.js';
import { MpwError } from '../../src/errors.js';
import { getProvider } from '../../src/providers/registry.js';
import { readVersion } from '../../src/version.js';
import { captureIo } from './helpers.js';

describe('config-snippet', () => {
  it('claude-desktop and cursor print the mcpServers JSON with a password command placeholder', () => {
    for (const client of ['claude-desktop', 'cursor'] as const) {
      const io = captureIo();
      expect(runConfigSnippet({ client, email: 'user@example.test', provider: 'seznam' }, 'en', io)).toBe(0);
      const json = JSON.parse(io.stdout.join('\n')) as {
        mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }>;
      };
      const server = json.mcpServers['mpw-ai'];
      expect(server?.command).toBe('npx');
      expect(server?.args).toEqual(['-y', `mpw-ai@${readVersion()}`]);
      expect(server?.args[1]).toMatch(/^mpw-ai@\d+\.\d+\.\d+/); // pinned, never a floating `npx mpw-ai`
      expect(server?.env).toEqual({
        MPW_EMAIL: 'user@example.test',
        MPW_PROVIDER: 'seznam',
        MPW_PASSWORD_COMMAND: 'pass show mail/work',
      });
      expect(JSON.stringify(json)).not.toContain('"MPW_PASSWORD"');
      expect(io.stderr.join('\n')).toMatch(/PLAIN TEXT/);
      expect(io.stderr.join('\n')).toContain('pass show mail/work');
    }
  });

  it('claude-code prints a claude mcp add command (and a Czech warning)', () => {
    const io = captureIo();
    runConfigSnippet({ client: 'claude-code', email: 'user@example.test', provider: 'hukot' }, 'cs', io);
    expect(io.stdout.join('\n')).toBe(
      `claude mcp add mpw-ai -e MPW_EMAIL=user@example.test -e MPW_PROVIDER=hukot -e 'MPW_PASSWORD_COMMAND=pass show mail/work' -- npx -y mpw-ai@${readVersion()}`,
    );
    expect(io.stderr.join('\n')).toContain('ČITELNÝ TEXT');
  });

  it('shell-quotes hostile values for posix, powershell, and cmd', () => {
    expect(buildSnippet('claude-code', { email: "a'b@example.test", shell: 'posix' })).toContain(
      "'MPW_EMAIL=a'\\''b@example.test'",
    );
    expect(buildSnippet('claude-code', { email: "a'b@example.test", shell: 'powershell' })).toContain(
      "'MPW_EMAIL=a''b@example.test'",
    );
    expect(buildSnippet('claude-code', { email: 'a"b@example.test', shell: 'cmd' })).toContain(
      '"MPW_EMAIL=a""b@example.test"',
    );
  });

  it('rejects a missing or unknown client with a usage error', () => {
    expect(() => runConfigSnippet({}, 'en', captureIo())).toThrow(UsageError);
    expect(() => runConfigSnippet({ client: 'vim' }, 'en', captureIo())).toThrow(UsageError);
  });
});

describe('providers', () => {
  it('list prints a table with id, name, country, verified, supported', () => {
    const io = captureIo();
    expect(runProviders(['list'], 'en', io)).toBe(0);
    const out = io.stdout.join('\n');
    expect(out.split('\n')[0]).toMatch(/^id\s+name\s+country\s+verified\s+supported$/);
    expect(out).toContain('seznam');
    expect(out).toContain('outlook');
  });

  it('show prints the record with notes in the chosen language', () => {
    const p = getProvider('hukot');
    const cs = captureIo();
    runProviders(['show', 'hukot'], 'cs', cs);
    expect(cs.stdout.join('\n')).toContain(p?.notes.cs);
    expect(cs.stdout.join('\n')).toContain('mail.hukot.net:993');
    const en = captureIo();
    runProviders(['show', 'hukot'], 'en', en);
    expect(en.stdout.join('\n')).toContain(p?.notes.en);
  });

  it('unknown id returns 1, missing id is a usage error', () => {
    const io = captureIo();
    expect(runProviders(['show', 'nope'], 'en', io)).toBe(1);
    expect(io.stderr.join('\n')).toContain('Known providers');
    expect(() => runProviders(['show'], 'en', io)).toThrow(UsageError);
  });
});

describe('init', () => {
  const resolved = {
    imap: { host: 'imap.seznam.cz', port: 993, security: 'tls' as const },
    smtp: null,
    detectedBy: 'domain' as const,
    heuristic: false,
    provider: getProvider('seznam'),
  };

  it('asks only for the e-mail, never for a password, and prints env + snippets', async () => {
    const ask = vi.fn(async (_question: string) => 'user@seznam.cz');
    const io = captureIo();
    const code = await runInit({}, 'en', io, { ask, resolve: async () => resolved });
    expect(code).toBe(0);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0]?.[0]).not.toMatch(/password/i);
    const out = io.stdout.join('\n');
    expect(out).toContain('MPW_EMAIL=user@seznam.cz');
    expect(out).toContain('MPW_PROVIDER=seznam');
    expect(out).toContain('MPW_PASSWORD_COMMAND=');
    expect(out).toContain('"mcpServers"');
    expect(out).toContain('claude mcp add mpw-ai');
    expect(out).toContain('found by: domain');
    expect(io.stderr.join('\n')).toMatch(/PLAIN TEXT/);
  });

  it('non-interactive flags need no questions', async () => {
    const ask = vi.fn();
    const seen: unknown[] = [];
    const io = captureIo();
    const code = await runInit({ email: 'user@example.test', provider: 'seznam' }, 'cs', io, {
      ask,
      resolve: async (account) => {
        seen.push(account);
        return resolved;
      },
    });
    expect(code).toBe(0);
    expect(ask).not.toHaveBeenCalled();
    expect(seen[0]).toMatchObject({ email: 'user@example.test', provider: 'seznam' });
    expect(io.stdout.join('\n')).toContain('Proměnné prostředí');
  });

  it('on detection failure explains and suggests MPW_PROVIDER / MPW_IMAP_HOST', async () => {
    const io = captureIo();
    const code = await runInit({ email: 'user@example.test' }, 'en', io, {
      resolve: async () => {
        throw new MpwError('config', 'No mail server found');
      },
    });
    expect(code).toBe(1);
    const err = io.stderr.join('\n');
    expect(err).toContain('No mail server found');
    expect(err).toContain('MPW_PROVIDER');
    expect(err).toContain('MPW_IMAP_HOST');
  });

  it('rejects an invalid e-mail with exit code 2', async () => {
    const io = captureIo();
    expect(await runInit({ email: 'not-an-email' }, 'en', io, { resolve: async () => resolved })).toBe(2);
  });
});

const dist = new URL('../../dist/index.js', import.meta.url);
describe.skipIf(!existsSync(dist))('router (dist)', () => {
  const run = (args: string[]): { status: number | null; stdout: string } => {
    const r = spawnSync(process.execPath, [fileURLToPath(dist), ...args], {
      encoding: 'utf8',
      env: { ...process.env, MPW_LANG: 'en' },
    });
    return { status: r.status, stdout: r.stdout };
  };

  it('--version and --help exit 0; --help lists every command', () => {
    expect(run(['--version']).status).toBe(0);
    const help = run(['--help']);
    expect(help.status).toBe(0);
    for (const word of ['serve', 'init', 'doctor', 'providers', 'outbox', 'config-snippet']) {
      expect(help.stdout).toContain(word);
    }
  });

  it('unknown command and usage errors exit 2; unknown provider exits 1', () => {
    expect(run(['frobnicate']).status).toBe(2);
    expect(run(['config-snippet']).status).toBe(2);
    expect(run(['outbox', 'approve']).status).toBe(2);
    expect(run(['providers', 'show', 'nope']).status).toBe(1);
  });
});
