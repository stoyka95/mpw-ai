import { execFile } from 'node:child_process';
import { MpwError } from '../errors.js';
import type { AccountConfig } from './schema.js';

const COMMAND_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_BYTES = 64 * 1024;

/**
 * Splits a command line into argv without invoking a shell. Supports "double" and 'single'
 * quotes. A backslash is literal (Windows paths), except inside double quotes where `\"` and `\\`
 * are escapes. Throws MpwError('config') for an unterminated quote.
 */
export function tokenizeCommand(input: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let inToken = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charAt(i);
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
    } else if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '\\' && (input[i + 1] === '"' || input[i + 1] === '\\')) {
        cur += input.charAt(i + 1);
        i++;
      } else {
        cur += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
    } else if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(cur);
        cur = '';
        inToken = false;
      }
    } else {
      cur += ch;
      inToken = true;
    }
  }
  if (quote !== null) {
    throw new MpwError('config', 'auth.passwordCommand has an unterminated quote.');
  }
  if (inToken) tokens.push(cur);
  return tokens;
}

// Variables a password manager (pass, gpg, keychain helpers, 1Password/Bitwarden CLIs) may need to run.
// Everything else - in particular MPW_PASSWORD and any other MPW_* variable - is withheld from the child.
const PASSWORD_COMMAND_ENV_KEYS = [
  'PATH',
  'PATHEXT',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'TEMP',
  'TMP',
  'SystemRoot',
  'APPDATA',
  'LOCALAPPDATA',
  'USERPROFILE',
  'GNUPGHOME',
  'PASSWORD_STORE_DIR',
  'GPG_TTY',
  'SSH_AUTH_SOCK',
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'DBUS_SESSION_BUS_ADDRESS',
  'XDG_RUNTIME_DIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'BW_SESSION',
  'BITWARDENCLI_APPDATA_DIR',
  'OP_SERVICE_ACCOUNT_TOKEN',
  'OP_ACCOUNT',
  'OP_BIOMETRIC_UNLOCK_ENABLED',
] as const;

/** The minimal environment handed to `auth.passwordCommand` (only variables that are set). */
export function passwordCommandEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const key of PASSWORD_COMMAND_ENV_KEYS) {
    const v = env[key];
    if (v !== undefined) out[key] = v;
  }
  return out;
}

/** Exported for tests (custom timeout). */
export function runCommand(
  argv: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number = COMMAND_TIMEOUT_MS,
): Promise<string> {
  const [file, ...args] = argv;
  if (file === undefined || file === '') {
    throw new MpwError('config', 'auth.passwordCommand is empty.');
  }
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: MAX_OUTPUT_BYTES,
        env,
        windowsHide: true,
        encoding: 'utf8',
        shell: false,
      },
      (err, stdout) => {
        if (err) {
          // Deliberately no stdout/stderr in the message: it may contain the secret.
          const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
          if (e.killed || e.signal === 'SIGTERM') {
            reject(
              new MpwError('timeout', `auth.passwordCommand did not finish within ${timeoutMs / 1000} s.`, {
                hint: 'The command must print the password and exit; it must not prompt interactively.',
              }),
            );
          } else if (e.code === 'ENOENT') {
            reject(
              new MpwError('config', `auth.passwordCommand: program "${file}" was not found.`, {
                hint: 'Use a program on PATH or an absolute path. No shell is used, so shell syntax (pipes, $VARS) does not work; use the array form to be explicit.',
              }),
            );
          } else {
            reject(
              new MpwError(
                'config',
                `auth.passwordCommand "${file}" failed${typeof e.code === 'number' ? ` with exit code ${e.code}` : ''}.`,
                { hint: 'Run the command manually in a terminal to see its error output.' },
              ),
            );
          }
          return;
        }
        resolve(stdout);
      },
    );
    // Never let the command wait for input: it must print the password and exit.
    child.stdin?.end();
  });
}

/**
 * The password could not be obtained (env variable missing, `passwordCommand` failed, empty output). Same
 * category/message/hint as the underlying error; the class only lets callers (doctor) tell it apart from a
 * bad configuration file. Never carries the password or the command's output.
 */
export class PasswordError extends MpwError {}

/** Resolves the account password from env or from an external command. Never logged, never stored. */
export async function getPassword(
  account: AccountConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  try {
    return await resolvePassword(account, env);
  } catch (err) {
    if (err instanceof MpwError && !(err instanceof PasswordError)) {
      throw new PasswordError(err.category, err.message, {
        ...(err.hint !== undefined ? { hint: err.hint } : {}),
        cause: err,
      });
    }
    throw err;
  }
}

async function resolvePassword(
  account: AccountConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const { passwordEnv, passwordCommand } = account.auth;
  if (passwordEnv !== undefined) {
    const value = env[passwordEnv];
    if (value === undefined || value === '') {
      throw new MpwError('config', `Environment variable ${passwordEnv} is not set or empty.`, {
        hint: `Set ${passwordEnv} to the mailbox (app) password in the environment of the MCP server.`,
      });
    }
    return value;
  }
  if (passwordCommand !== undefined) {
    const argv =
      typeof passwordCommand === 'string' ? tokenizeCommand(passwordCommand) : [...passwordCommand];
    const out = await runCommand(argv, passwordCommandEnv(env));
    const value = out.replace(/(\r?\n)+$/, '');
    if (value === '') {
      throw new MpwError('config', 'auth.passwordCommand printed nothing (empty password).');
    }
    return value;
  }
  throw new MpwError('config', 'Account has neither auth.passwordEnv nor auth.passwordCommand.');
}
