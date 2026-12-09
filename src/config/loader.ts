import { readFileSync } from 'node:fs';
import type { ZodError } from 'zod';
import { MpwError } from '../errors.js';
import { log } from '../log.js';
import { configPath } from './paths.js';
import { configFileSchema, PERMISSIONS, type AppConfig, type Endpoint, type Security } from './schema.js';

type Env = NodeJS.ProcessEnv;

const ENV_ACCOUNT_ID = 'default';

function pick(env: Env, key: string): string | undefined {
  const v = env[key];
  return v !== undefined && v.trim() !== '' ? v.trim() : undefined;
}

/** `accounts.work.auth: <message>` per issue, one per line. */
export function formatZodIssues(error: ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.map(String).join('.');
      return `${path === '' ? '(root)' : path}: ${issue.message}`;
    })
    .join('\n');
}

function securityForPort(port: number): Security | undefined {
  if (port === 993 || port === 465) return 'tls';
  if (port === 143 || port === 587) return 'starttls';
  return undefined;
}

function parsePort(env: Env, key: string): number | undefined {
  const raw = pick(env, key);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || n < 1 || n > 65535) {
    throw new MpwError('config', `${key} must be a port number between 1 and 65535 (got "${raw}").`);
  }
  return n;
}

function endpointOverride(env: Env, prefix: 'IMAP' | 'SMTP'): Partial<Endpoint> | undefined {
  const host = pick(env, `MPW_${prefix}_HOST`);
  const port = parsePort(env, `MPW_${prefix}_PORT`);
  if (host === undefined && port === undefined) return undefined;
  const out: Partial<Endpoint> = {};
  if (host !== undefined) out.host = host;
  if (port !== undefined) {
    out.port = port;
    const security = securityForPort(port);
    if (security) out.security = security;
  }
  return out;
}

function parsePermissions(env: Env): string[] | undefined {
  const raw = pick(env, 'MPW_PERMISSIONS');
  if (raw === undefined) return undefined;
  const list = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s !== '');
  const unknown = list.filter((p) => !(PERMISSIONS as readonly string[]).includes(p));
  if (unknown.length > 0) {
    throw new MpwError('config', `MPW_PERMISSIONS contains unknown value(s): ${unknown.join(', ')}.`, {
      hint: `Allowed values: ${PERMISSIONS.join(', ')}.`,
    });
  }
  return list;
}

function fromEnv(env: Env, email: string): AppConfig {
  const account: Record<string, unknown> = {
    email,
    auth: pick(env, 'MPW_PASSWORD_COMMAND')
      ? { passwordCommand: pick(env, 'MPW_PASSWORD_COMMAND') }
      : { passwordEnv: 'MPW_PASSWORD' },
  };
  const username = pick(env, 'MPW_USERNAME');
  if (username) account['username'] = username;
  const provider = pick(env, 'MPW_PROVIDER');
  if (provider) account['provider'] = provider.toLowerCase();
  const imap = endpointOverride(env, 'IMAP');
  if (imap) account['imap'] = imap;
  const smtp = endpointOverride(env, 'SMTP');
  if (smtp) account['smtp'] = smtp;
  const permissions = parsePermissions(env);
  if (permissions) account['permissions'] = permissions;
  const special: Record<string, string> = {};
  for (const role of ['drafts', 'sent', 'trash', 'junk', 'archive']) {
    const v = pick(env, `MPW_FOLDER_${role.toUpperCase()}`);
    if (v !== undefined) special[role] = v;
  }
  if (Object.keys(special).length > 0) account['folders'] = { special };
  // No MPW_INSECURE_TLS: certificate validation can only be switched off in a config file (see schema.ts).
  const trusted = pick(env, 'MPW_TRUSTED_AUTHSERV_IDS');
  if (trusted) {
    account['trustedAuthservIds'] = trusted
      .split(',')
      .map((x) => x.trim())
      .filter((x) => x !== '');
  }

  const parsed = configFileSchema.safeParse({ accounts: { [ENV_ACCOUNT_ID]: account } });
  if (!parsed.success) {
    throw new MpwError(
      'config',
      `Invalid MPW_* environment configuration:\n${formatZodIssues(parsed.error)}`,
    );
  }
  return { accounts: parsed.data.accounts, limits: parsed.data.limits, source: 'env' };
}

/** 1-based line of a JSON.parse failure, derived from the numeric position/line in the engine message only. */
function jsonErrorLine(source: string, err: unknown): number | null {
  const message = err instanceof Error ? err.message : '';
  const lineMatch = /\(line (\d{1,9}) column \d{1,9}\)/.exec(message);
  if (lineMatch?.[1]) return Number(lineMatch[1]);
  const posMatch = /position (\d{1,12})/.exec(message);
  if (!posMatch?.[1]) return null;
  const pos = Math.min(Number(posMatch[1]), source.length);
  let line = 1;
  for (let i = source.indexOf('\n'); i !== -1 && i < pos; i = source.indexOf('\n', i + 1)) line++;
  return line;
}

function fromFile(path: string): AppConfig {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new MpwError('config', `Config file not found: ${path}`, {
        hint: 'Run `mpw-ai init`, or set MPW_EMAIL (and MPW_PASSWORD) for single-account mode.',
        cause: err,
      });
    }
    throw new MpwError('config', `Cannot read config file ${path}: ${code ?? 'unknown error'}`, {
      cause: err,
    });
  }
  let json: unknown;
  const source = text.replace(/^\uFEFF/, '');
  try {
    json = JSON.parse(source);
  } catch (err) {
    // The engine's message quotes a snippet of the file, which may sit next to secrets: report the line only.
    const line = jsonErrorLine(source, err);
    throw new MpwError(
      'config',
      `config file is not valid JSON at ${path}${line !== null ? ` (line ${line})` : ''}`,
    );
  }
  const parsed = configFileSchema.safeParse(json);
  if (!parsed.success) {
    throw new MpwError('config', `Invalid config file ${path}:\n${formatZodIssues(parsed.error)}`);
  }
  return { accounts: parsed.data.accounts, limits: parsed.data.limits, source: 'file', path };
}

/** Env mode (MPW_EMAIL set) or file mode (configPath()). Throws MpwError('config') on any problem. */
export async function loadConfig(env: Env = process.env): Promise<AppConfig> {
  const email = pick(env, 'MPW_EMAIL');
  if (email !== undefined) {
    if (pick(env, 'MPW_CONFIG') !== undefined) {
      log.warn(
        'Both MPW_EMAIL and MPW_CONFIG are set; using single-account env mode (MPW_EMAIL) and ignoring MPW_CONFIG.',
      );
    }
    return fromEnv(env, email);
  }
  return fromFile(configPath(env));
}
