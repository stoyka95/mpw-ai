/** Tiny argv parser (no dependency). `-x` short flags and `--long`, `--long=value`, `--long value`. */
export interface ParsedArgs {
  /** First non-option token, e.g. `serve`, `doctor`, `providers`. */
  command?: string;
  /** Remaining non-option tokens after the command, e.g. `['list']`, `['show', 'hukot']`. */
  positionals: string[];
  /** Option values; `true` for a bare flag. */
  options: Record<string, string | true>;
}

const SHORT_ALIASES: Record<string, string> = { v: 'version', h: 'help' };

/** Options that take a following value token (unknown flags never swallow a command or positional). */
const VALUE_OPTIONS = new Set(['lang', 'account', 'client', 'email', 'provider', 'shell']);

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const options: Record<string, string | true> = {};
  const tokens: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === '--') {
      tokens.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--') && arg.length > 2) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        options[arg.slice(2, eq)] = arg.slice(eq + 1);
        continue;
      }
      const name = arg.slice(2);
      const next = argv[i + 1];
      if (VALUE_OPTIONS.has(name) && next !== undefined && !next.startsWith('-')) {
        options[name] = next;
        i++;
      } else {
        options[name] = true;
      }
    } else if (arg.startsWith('-') && arg.length > 1) {
      for (const ch of arg.slice(1)) options[SHORT_ALIASES[ch] ?? ch] = true;
    } else {
      tokens.push(arg);
    }
  }
  const [command, ...positionals] = tokens;
  return { ...(command !== undefined ? { command } : {}), positionals, options };
}
