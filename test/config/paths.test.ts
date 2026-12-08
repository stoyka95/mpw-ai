import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { auditPath, configPath, outboxDir, stateDir } from '../../src/config/paths.js';

describe('configPath', () => {
  it('MPW_CONFIG wins on every platform', () => {
    expect(configPath({ MPW_CONFIG: '/x/c.json', XDG_CONFIG_HOME: '/xdg' }, 'linux')).toBe('/x/c.json');
    expect(configPath({ MPW_CONFIG: 'C:\\c.json', APPDATA: 'C:\\A' }, 'win32')).toBe('C:\\c.json');
  });
  it('win32 uses %APPDATA%', () => {
    expect(configPath({ APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }, 'win32')).toBe(
      'C:\\Users\\u\\AppData\\Roaming\\mpw-ai\\config.json',
    );
  });
  it('uses XDG_CONFIG_HOME, then ~/.config', () => {
    expect(configPath({ XDG_CONFIG_HOME: '/xdg' }, 'linux')).toBe('/xdg/mpw-ai/config.json');
    expect(configPath({ HOME: '/home/u' }, 'linux')).toBe('/home/u/.config/mpw-ai/config.json');
    expect(configPath({ HOME: '/Users/u' }, 'darwin')).toBe('/Users/u/.config/mpw-ai/config.json');
  });
  it('ignores empty overrides', () => {
    expect(configPath({ MPW_CONFIG: '', XDG_CONFIG_HOME: ' ', HOME: '/h' }, 'linux')).toBe(
      '/h/.config/mpw-ai/config.json',
    );
  });
});

describe('stateDir / outboxDir / auditPath', () => {
  it('MPW_STATE_DIR wins', () => {
    const env = { MPW_STATE_DIR: '/tmp/state', XDG_STATE_HOME: '/xdg' };
    expect(stateDir(env, 'linux')).toBe('/tmp/state');
    expect(outboxDir(env, 'linux')).toBe(path.posix.join('/tmp/state', 'outbox'));
    expect(auditPath(env, 'linux')).toBe(path.posix.join('/tmp/state', 'audit.jsonl'));
  });
  it('win32 uses %LOCALAPPDATA%', () => {
    const env = { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' };
    expect(stateDir(env, 'win32')).toBe('C:\\Users\\u\\AppData\\Local\\mpw-ai');
    expect(outboxDir(env, 'win32')).toBe('C:\\Users\\u\\AppData\\Local\\mpw-ai\\outbox');
    expect(auditPath(env, 'win32')).toBe('C:\\Users\\u\\AppData\\Local\\mpw-ai\\audit.jsonl');
  });
  it('uses XDG_STATE_HOME, then ~/.local/state', () => {
    expect(stateDir({ XDG_STATE_HOME: '/xs' }, 'linux')).toBe('/xs/mpw-ai');
    expect(stateDir({ HOME: '/home/u' }, 'linux')).toBe('/home/u/.local/state/mpw-ai');
    expect(auditPath({ HOME: '/home/u' }, 'linux')).toBe('/home/u/.local/state/mpw-ai/audit.jsonl');
  });
});
