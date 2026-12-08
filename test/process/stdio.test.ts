import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const ENTRY = join(ROOT, 'dist', 'index.js');
const PASSWORD = 'not-a-real-password';

const READ = [
  'account_status',
  'get_message',
  'list_accounts',
  'list_attachments',
  'list_folders',
  'read_attachment',
  'search_messages',
];
const ALL = [
  ...READ,
  'create_draft',
  'mark_messages',
  'move_messages',
  'request_send',
  'trash_messages',
].sort();

let tmp: string;
let buildFailure: string | undefined;

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'mpw-proc-'));
  if (!existsSync(ENTRY)) {
    const r = spawnSync('npm', ['run', 'build'], { cwd: ROOT, encoding: 'utf8' });
    if (r.status !== 0 || !existsSync(ENTRY)) {
      buildFailure = `dist/index.js is missing and \`npm run build\` failed:\n${r.stdout}\n${r.stderr}`;
    }
  }
}, 120_000);
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function baseEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env['PATH'],
    HOME: tmp,
    MPW_EMAIL: 'user@example.test',
    MPW_PASSWORD: PASSWORD,
    MPW_IMAP_HOST: '127.0.0.1',
    MPW_IMAP_PORT: '1',
    MPW_STATE_DIR: join(tmp, 'state'),
    MPW_CONFIG: join(tmp, 'does-not-exist.json'),
    ...extra,
  };
  return env;
}

interface Run {
  child: ChildProcessWithoutNullStreams;
  stdout: () => string;
  stderr: () => string;
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function start(env: NodeJS.ProcessEnv): Run {
  if (buildFailure) throw new Error(buildFailure);
  const child = spawn(process.execPath, [ENTRY], { cwd: ROOT, env, stdio: 'pipe' });
  let out = '';
  let err = '';
  child.stdout.setEncoding('utf8').on('data', (d: string) => (out += d));
  child.stderr.setEncoding('utf8').on('data', (d: string) => (err += d));
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on('close', (code, signal) => resolve({ code, signal }));
  });
  return { child, stdout: () => out, stderr: () => err, exit };
}

const send = (run: Run, msg: object): void => {
  run.child.stdin.write(JSON.stringify(msg) + '\n');
};

async function waitFor(cond: () => boolean, ms = 8000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timeout waiting for condition');
    await new Promise((r) => setTimeout(r, 25));
  }
}

const lines = (s: string): string[] => s.split('\n').filter((l) => l.trim() !== '');

async function session(env: NodeJS.ProcessEnv): Promise<{ run: Run; names: string[]; code: number | null }> {
  const run = start(env);
  send(run, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'proc-test', version: '0.0.0' },
    },
  });
  await waitFor(() => lines(run.stdout()).length >= 1);
  send(run, { jsonrpc: '2.0', method: 'notifications/initialized' });
  send(run, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  await waitFor(() => lines(run.stdout()).length >= 2);
  const start2 = Date.now();
  run.child.stdin.end();
  const { code } = await run.exit;
  expect(Date.now() - start2).toBeLessThan(5000);
  const list = lines(run.stdout())
    .map((l) => JSON.parse(l) as { id?: number; result?: { tools: { name: string }[] } })
    .find((m) => m.id === 2);
  return { run, names: (list?.result?.tools ?? []).map((t) => t.name).sort(), code };
}

function expectCleanJsonRpc(run: Run): void {
  const ls = lines(run.stdout());
  expect(ls.length).toBeGreaterThanOrEqual(2);
  for (const l of ls) {
    const m = JSON.parse(l) as { jsonrpc?: string };
    expect(m.jsonrpc).toBe('2.0');
  }
  expect(run.stdout()).not.toContain(PASSWORD);
  expect(run.stderr()).not.toContain(PASSWORD);
}

describe('built server as a subprocess', () => {
  it('speaks only JSON-RPC on stdout, lists the 7 read tools, logs on stderr, exits 0 on stdin close', async () => {
    const { run, names, code } = await session(baseEnv());
    expectCleanJsonRpc(run);
    expect(names).toEqual(READ);
    expect(run.stderr()).toMatch(/\[mpw-ai\]/);
    expect(code).toBe(0);
  }, 30_000);

  it('lists all 12 tools with every permission', async () => {
    const { run, names, code } = await session(
      baseEnv({ MPW_PERMISSIONS: 'read,draft,organize,trash,send' }),
    );
    expectCleanJsonRpc(run);
    expect(names).toEqual(ALL);
    expect(code).toBe(0);
  }, 30_000);

  it('an invalid config file exits 1 with nothing on stdout and a helpful message on stderr', async () => {
    const bad = join(tmp, 'bad-config.json');
    writeFileSync(bad, '{ this is not json');
    const env = baseEnv({ MPW_CONFIG: bad });
    delete env['MPW_EMAIL'];
    const run = start(env);
    const { code } = await Promise.race([
      run.exit,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('did not exit in 5s')), 5000)),
    ]);
    expect(code).toBe(1);
    expect(run.stdout()).toBe('');
    expect(run.stderr()).toMatch(/not valid JSON|Invalid config/i);
    expect(run.stderr()).toContain(bad);
    expect(run.stderr()).not.toContain(PASSWORD);
  }, 30_000);
});
