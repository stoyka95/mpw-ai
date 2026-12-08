import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveLang, t } from '../src/i18n.js';

afterEach(() => vi.unstubAllEnvs());

describe('resolveLang', () => {
  it('explicit wins over env', () => {
    vi.stubEnv('MPW_LANG', 'cs');
    expect(resolveLang('en')).toBe('en');
  });
  it('MPW_LANG wins over LANG', () => {
    vi.stubEnv('MPW_LANG', 'en');
    vi.stubEnv('LANG', 'cs_CZ.UTF-8');
    expect(resolveLang()).toBe('en');
  });
  it('LANG cs or sk gives cs, anything else gives en', () => {
    vi.stubEnv('MPW_LANG', '');
    vi.stubEnv('LANG', 'cs_CZ.UTF-8');
    expect(resolveLang()).toBe('cs');
    vi.stubEnv('LANG', 'sk_SK.UTF-8');
    expect(resolveLang()).toBe('cs');
    vi.stubEnv('LANG', 'de_DE.UTF-8');
    expect(resolveLang()).toBe('en');
  });
});

describe('t', () => {
  it('substitutes variables', () => {
    expect(t('cli.unknown_command', 'en', { command: 'foo' })).toBe('Unknown command: foo');
    expect(t('cli.unknown_command', 'cs', { command: 'foo' })).toBe('Neznámý příkaz: foo');
  });
  it('returns the key when it is unknown', () => {
    expect(t('no.such.key', 'cs')).toBe('no.such.key');
  });
});
