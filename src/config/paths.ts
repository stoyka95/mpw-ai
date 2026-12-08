import { homedir } from 'node:os';
import path from 'node:path';

type Env = NodeJS.ProcessEnv;

function pick(env: Env, key: string): string | undefined {
  const v = env[key];
  return v && v.trim() !== '' ? v : undefined;
}

function home(env: Env, platform: NodeJS.Platform): string {
  return pick(env, platform === 'win32' ? 'USERPROFILE' : 'HOME') ?? homedir();
}

/** Platform-specific path module so Windows paths are built correctly when tested on Linux. */
function pathFor(platform: NodeJS.Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix;
}

export function configPath(env: Env = process.env, platform: NodeJS.Platform = process.platform): string {
  const explicit = pick(env, 'MPW_CONFIG');
  if (explicit) return explicit;
  const p = pathFor(platform);
  if (platform === 'win32') {
    const appData = pick(env, 'APPDATA');
    if (appData) return p.join(appData, 'mpw-ai', 'config.json');
    return p.join(home(env, platform), 'AppData', 'Roaming', 'mpw-ai', 'config.json');
  }
  const xdg = pick(env, 'XDG_CONFIG_HOME');
  if (xdg) return p.join(xdg, 'mpw-ai', 'config.json');
  return p.join(home(env, platform), '.config', 'mpw-ai', 'config.json');
}

export function stateDir(env: Env = process.env, platform: NodeJS.Platform = process.platform): string {
  const explicit = pick(env, 'MPW_STATE_DIR');
  if (explicit) return explicit;
  const p = pathFor(platform);
  if (platform === 'win32') {
    const local = pick(env, 'LOCALAPPDATA');
    if (local) return p.join(local, 'mpw-ai');
    return p.join(home(env, platform), 'AppData', 'Local', 'mpw-ai');
  }
  const xdg = pick(env, 'XDG_STATE_HOME');
  if (xdg) return p.join(xdg, 'mpw-ai');
  return p.join(home(env, platform), '.local', 'state', 'mpw-ai');
}

export function outboxDir(env: Env = process.env, platform: NodeJS.Platform = process.platform): string {
  return pathFor(platform).join(stateDir(env, platform), 'outbox');
}

export function auditPath(env: Env = process.env, platform: NodeJS.Platform = process.platform): string {
  return pathFor(platform).join(stateDir(env, platform), 'audit.jsonl');
}
