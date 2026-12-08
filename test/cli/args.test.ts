import { describe, expect, it } from 'vitest';
import { parseArgs } from '../../src/cli/args.js';

describe('parseArgs', () => {
  it('handles no arguments', () => {
    expect(parseArgs([])).toEqual({ positionals: [], options: {} });
  });
  it('command and positionals', () => {
    expect(parseArgs(['outbox', 'approve', 'ob_0123456789ab'])).toEqual({
      command: 'outbox',
      positionals: ['approve', 'ob_0123456789ab'],
      options: {},
    });
  });
  it('--opt value, --opt=value and bare flags', () => {
    const r = parseArgs(['doctor', '--account', 'work', '--lang=cs', '--verbose']);
    expect(r.command).toBe('doctor');
    expect(r.options).toEqual({ account: 'work', lang: 'cs', verbose: true });
  });
  it('short aliases and boolean options do not swallow the command', () => {
    expect(parseArgs(['-v']).options['version']).toBe(true);
    expect(parseArgs(['--help', 'doctor'])).toMatchObject({ command: 'doctor', options: { help: true } });
    expect(parseArgs(['-h']).options['help']).toBe(true);
  });
  it('-- stops option parsing', () => {
    expect(parseArgs(['serve', '--', '--weird'])).toMatchObject({
      command: 'serve',
      positionals: ['--weird'],
    });
  });
});
