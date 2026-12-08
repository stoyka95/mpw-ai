/** Output seam so CLI commands are testable. CLI code is the only place that may use console.*. */
export interface Io {
  out(line: string): void;
  err(line: string): void;
}

export const consoleIo: Io = {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
};

/** Thrown for wrong command usage; the router maps it to exit code 2. */
export class UsageError extends Error {
  constructor(
    readonly key: string,
    readonly vars: Record<string, string | number> = {},
  ) {
    super(key);
    this.name = 'UsageError';
  }
}

export function optionString(options: Record<string, string | true>, name: string): string | undefined {
  const v = options[name];
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}
