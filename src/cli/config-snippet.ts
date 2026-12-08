import { t, type Lang } from '../i18n.js';
import { readVersion } from '../version.js';
import { UsageError, optionString, type Io } from './io.js';

export const CLIENTS = ['claude-desktop', 'claude-code', 'cursor'] as const;
export type Client = (typeof CLIENTS)[number];

export interface SnippetInput {
  email?: string;
  provider?: string;
}

const PLACEHOLDER_EMAIL = 'you@example.com';
const PLACEHOLDER_PASSWORD_COMMAND = 'pass show mail/work';

export function snippetEnv(input: SnippetInput): Record<string, string> {
  return {
    MPW_EMAIL: input.email ?? PLACEHOLDER_EMAIL,
    ...(input.provider ? { MPW_PROVIDER: input.provider } : {}),
    MPW_PASSWORD_COMMAND: PLACEHOLDER_PASSWORD_COMMAND,
  };
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** `mpw-ai@<version>`: pinned so a later (possibly compromised) release is never fetched by `npx -y` silently. */
export function packageSpec(): string {
  const version = readVersion();
  return version === '0.0.0' ? 'mpw-ai' : `mpw-ai@${version}`;
}

export function buildSnippet(client: Client, input: SnippetInput): string {
  const env = snippetEnv(input);
  if (client === 'claude-code') {
    const flags = Object.entries(env)
      .map(([k, v]) => `-e ${shellQuote(`${k}=${v}`)}`)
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

export function printSnippetWarning(io: Io, lang: Lang): void {
  io.err(t('snippet.warning', lang));
}

export function runConfigSnippet(options: Record<string, string | true>, lang: Lang, io: Io): number {
  const client = optionString(options, 'client');
  if (client === undefined || !isClient(client)) {
    throw new UsageError('snippet.bad_client', { clients: CLIENTS.join(', ') });
  }
  const email = optionString(options, 'email');
  const provider = optionString(options, 'provider');
  io.out(buildSnippet(client, { ...(email ? { email } : {}), ...(provider ? { provider } : {}) }));
  printSnippetWarning(io, lang);
  return 0;
}
