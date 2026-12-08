/**
 * Stderr-only logger. stdout belongs to the MCP protocol and must never be written to
 * from server code. Meta keys that look secret-like are redacted.
 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const SECRET_KEY = /pass|secret|token|auth/i;
const MAX_DEPTH = 5;

function currentLevel(): number {
  const raw = process.env['MPW_LOG_LEVEL']?.toLowerCase();
  if (raw && raw in LEVELS) return LEVELS[raw as LogLevel];
  return LEVELS.info;
}

function redact(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return '[truncated]';
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value instanceof Error) return { name: value.name, message: value.message };
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SECRET_KEY.test(k) ? '[redacted]' : redact(v, depth + 1);
    }
    return out;
  }
  return value;
}

function write(level: LogLevel, msg: string, meta?: object): void {
  if (LEVELS[level] < currentLevel()) return;
  let line = `[mpw-ai] ${level.toUpperCase()} ${msg}`;
  if (meta !== undefined) {
    try {
      line += ` ${JSON.stringify(redact(meta))}`;
    } catch {
      line += ' {"meta":"[unserializable]"}';
    }
  }
  process.stderr.write(line + '\n');
}

export const log = {
  debug: (msg: string, meta?: object): void => write('debug', msg, meta),
  info: (msg: string, meta?: object): void => write('info', msg, meta),
  warn: (msg: string, meta?: object): void => write('warn', msg, meta),
  error: (msg: string, meta?: object): void => write('error', msg, meta),
};
