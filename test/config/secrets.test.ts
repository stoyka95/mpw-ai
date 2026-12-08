import { describe, expect, it } from 'vitest';
import { getPassword, runCommand, tokenizeCommand } from '../../src/config/secrets.js';
import type { AccountConfig, AuthConfig } from '../../src/config/schema.js';
import { MpwError } from '../../src/errors.js';

const SECRET = 'not-a-real-password';

function account(auth: AuthConfig): AccountConfig {
  return {
    email: 'user@example.test',
    auth,
    permissions: ['read'],
    folders: { allow: ['*'], deny: [] },
    insecureTls: false,
  };
}

async function failure(p: Promise<unknown>): Promise<MpwError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(MpwError);
    return err as MpwError;
  }
  throw new Error('expected rejection');
}

/** A node one-liner as an argv array (no shell involved). */
const node = (script: string): string[] => [process.execPath, '-e', script];

describe('tokenizeCommand', () => {
  it('splits on whitespace', () => {
    expect(tokenizeCommand('pass show mail/work')).toEqual(['pass', 'show', 'mail/work']);
    expect(tokenizeCommand('  a \t b\n c  ')).toEqual(['a', 'b', 'c']);
  });
  it('supports double and single quotes', () => {
    expect(tokenizeCommand(`cmd "a b" 'c d' e`)).toEqual(['cmd', 'a b', 'c d', 'e']);
  });
  it('joins adjacent quoted and unquoted parts and keeps empty quoted tokens', () => {
    expect(tokenizeCommand(`a"b c"d 'x'y ""`)).toEqual(['ab cd', 'xy', '']);
  });
  it('handles escapes only inside double quotes; backslash is literal elsewhere', () => {
    expect(tokenizeCommand('"say \\"hi\\" \\\\ ok"')).toEqual(['say "hi" \\ ok']);
    expect(tokenizeCommand('C:\\tools\\pass.exe show')).toEqual(['C:\\tools\\pass.exe', 'show']);
    expect(tokenizeCommand(`'a\\b'`)).toEqual(['a\\b']);
    expect(tokenizeCommand('"a\\nb"')).toEqual(['a\\nb']);
  });
  it('does not treat shell metacharacters specially', () => {
    expect(tokenizeCommand('echo $HOME | cat; rm -rf `x` > f')).toEqual([
      'echo',
      '$HOME',
      '|',
      'cat;',
      'rm',
      '-rf',
      '`x`',
      '>',
      'f',
    ]);
  });
  it('returns [] for blank input and rejects an unterminated quote', () => {
    expect(tokenizeCommand('   ')).toEqual([]);
    expect(() => tokenizeCommand('a "b')).toThrow(MpwError);
    expect(() => tokenizeCommand("a 'b")).toThrow(/unterminated/);
  });
});

describe('getPassword: passwordEnv', () => {
  it('returns the value from the given env', async () => {
    await expect(getPassword(account({ passwordEnv: 'X_PW' }), { X_PW: SECRET })).resolves.toBe(SECRET);
  });
  it('missing or empty variable -> MpwError(config) naming the variable but never a value', async () => {
    for (const env of [{}, { X_PW: '' }]) {
      const err = await failure(getPassword(account({ passwordEnv: 'X_PW' }), env));
      expect(err.category).toBe('config');
      expect(err.message).toContain('X_PW');
    }
  });
});

describe('getPassword: passwordCommand', () => {
  it('runs an argv array without a shell and trims the trailing newline', async () => {
    const pw = await getPassword(
      account({ passwordCommand: node(`process.stdout.write(${JSON.stringify(SECRET)} + '\\n')`) }),
      process.env,
    );
    expect(pw).toBe(SECRET);
  });

  it('trims CRLF but keeps inner and leading whitespace', async () => {
    const pw = await getPassword(
      account({ passwordCommand: node(`process.stdout.write(' a b \\r\\n')`) }),
      process.env,
    );
    expect(pw).toBe(' a b ');
  });

  it('string form is tokenized (quotes) and executed without a shell', async () => {
    // $HOME and ; would be interpreted by a shell; here they must arrive as literal argument text.
    const script = 'process.stdout.write(process.argv.slice(1).join("|"))';
    const cmd = `"${process.execPath}" -e '${script}' "a b" '$HOME; echo pwned'`;
    const pw = await getPassword(account({ passwordCommand: cmd }), process.env);
    expect(pw).toBe('a b|$HOME; echo pwned');
  });

  it('passes the supplied env to the child', async () => {
    const env = { ...process.env, MPW_TEST_SECRET: SECRET };
    const pw = await getPassword(
      account({ passwordCommand: node('process.stdout.write(process.env.MPW_TEST_SECRET)') }),
      env,
    );
    expect(pw).toBe(SECRET);
  });

  it('the child cannot hang on stdin', async () => {
    const script = `process.stdin.on('data',()=>{});process.stdin.on('end',()=>process.stdout.write(${JSON.stringify(SECRET)}));process.stdin.resume()`;
    await expect(getPassword(account({ passwordCommand: node(script) }), process.env)).resolves.toBe(SECRET);
  });

  it('non-zero exit -> MpwError(config) without leaking stdout/stderr', async () => {
    const script = `process.stdout.write(${JSON.stringify(SECRET)});process.stderr.write(${JSON.stringify(SECRET)});process.exit(3)`;
    const err = await failure(getPassword(account({ passwordCommand: node(script) }), process.env));
    expect(err.category).toBe('config');
    expect(err.message).toContain('exit code 3');
    expect(err.message).not.toContain(SECRET);
    expect(String(err.hint)).not.toContain(SECRET);
  });

  it('a command that does not finish in time -> MpwError(timeout)', async () => {
    const err = await failure(runCommand(node('setInterval(() => {}, 1000)'), process.env, 300));
    expect(err.category).toBe('timeout');
    expect(err.hint).toContain('interactively');
  });

  it('empty output -> MpwError(config)', async () => {
    const err = await failure(
      getPassword(account({ passwordCommand: node('process.stdout.write("\\n")') }), process.env),
    );
    expect(err.category).toBe('config');
    expect(err.message).toContain('empty password');
  });

  it('unknown program -> MpwError(config) with a no-shell hint', async () => {
    const err = await failure(
      getPassword(account({ passwordCommand: ['/definitely/not/a/program-mpw'] }), process.env),
    );
    expect(err.category).toBe('config');
    expect(err.message).toContain('not found');
    expect(err.hint).toContain('No shell');
  });

  it('empty command string / array -> MpwError(config)', async () => {
    const e1 = await failure(getPassword(account({ passwordCommand: '   ' }), process.env));
    expect(e1.category).toBe('config');
    const e2 = await failure(getPassword(account({ passwordCommand: [''] }), process.env));
    expect(e2.category).toBe('config');
  });

  it('neither option set -> MpwError(config)', async () => {
    const err = await failure(getPassword(account({}), {}));
    expect(err.category).toBe('config');
  });
});
