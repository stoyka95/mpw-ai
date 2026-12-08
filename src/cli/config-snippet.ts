import { t, type Lang } from '../i18n.js';
import { readVersion } from '../version.js';
import { UsageError, optionString, type Io } from './io.js';

export const CLIENTS = ['claude-desktop', 'claude-code', 'cursor'] as const;
export type Client = (typeof CLIENTS)[number];

export const SHELLS = ['posix', 'powershell', 'cmd'] as const;
export type ShellStyle = (typeof SHELLS)[number];

export interface SnippetInput {
  email?: string;
  provider?: string;
  imapHost?: string;
  shell?: ShellStyle;
}

const PLACEHOLDER_EMAIL = 'you@example.com';
const PLACEHOLDER_PASSWORD_COMMAND = 'pass show mail/work';

export function snippetEnv(input: SnippetInput): Record<string, string> {
  return {
    MPW_EMAIL: input.email ?? PLACEHOLDER_EMAIL,
    ...(input.provider ? { MPW_PROVIDER: input.provider } : {}),
    ...(input.imapHost ? { MPW_IMAP_HOST: input.imapHost } : {}),
    MPW_PASSWORD_COMMAND: PLACEHOLDER_PASSWORD_COMMAND,
  };
}

function defaultShell(): ShellStyle {
  return process.platform === 'win32' ? 'powershell' : 'posix';
}

function shellQuote(value: string, shell: ShellStyle): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  if (shell === 'powershell') return `'${value.replace(/'/g, "''")}'`;
  if (shell === 'cmd') return `"${value.replace(/"/g, '""')}"`;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** `mpw-ai@<version>`: pinned so a later (possibly compromised) release is never fetched by `npx -y` silently. */
export function packageSpec(): string {
  const version = readVersion();
  return version === '0.0.0' ? 'mpw-ai' : `mpw-ai@${version}`;
}

export function buildSnippet(client: Client, input: SnippetInput): string {
  const env = snippetEnv(input);
  if (client === 'claude-code') {
    const shell = input.shell ?? defaultShell();
    const flags = Object.entries(env)
      .map(([k, v]) => `-e ${shellQuote(`${k}=${v}`, shell)}`)
      .join(' ');
    return `claude mcp add mpw-ai ${flags} -- npx -y ${packageSpec()}`;
  }
  return JSON.stringify(
    { mcpServers: { 'mpw-ai': { command: 'npx', args: ['-y', packageSpec()], env } } },
    null,
    2,
  );
}

export function isClient(value: string): value is Client {
  return (CLIENTS as readonly string[]).includes(value);
}

function isShell(value: string): value is ShellStyle {
  return (SHELLS as readonly string[]).includes(value);
}

export function printSnippetWarning(io: Io, lang: Lang): void {
  io.err(t('snippet.warning', lang));
}

export function runConfigSnippet(options: Record<string, string | true>, lang: Lang, io: Io): number {
  const client = optionString(options, 'client');
  if (client === undefined || !isClient(client)) {
    throw new UsageError('snippet.bad_client', { clients: CLIENTS.join(', ') });
  }
  const shellRaw = optionString(options, 'shell');
  if (shellRaw !== undefined && !isShell(shellRaw)) {
    throw new UsageError('snippet.bad_shell', { shells: SHELLS.join(', ') });
  }
  const email = optionString(options, 'email');
  const provider = optionString(options, 'provider');
  io.out(
    buildSnippet(client, {
      ...(email ? { email } : {}),
      ...(provider ? { provider } : {}),
      ...(shellRaw ? { shell: shellRaw } : {}),
    }),
  );
  printSnippetWarning(io, lang);
  return 0;
}
