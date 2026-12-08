#!/usr/bin/env node
import { parseArgs } from './cli/args.js';
import { log } from './log.js';

async function main(argv: string[]): Promise<number> {
  const { command, options } = parseArgs(argv);

  if (options['version']) {
    (await import('./cli/info.js')).printVersion();
    return 0;
  }
  if (options['help'] || command === 'help') {
    (await import('./cli/info.js')).printHelp();
    return 0;
  }
  if (command === undefined || command === 'serve') {
    await (await import('./serve.js')).serve();
    return -1; // keep running; the transport closes the process
  }
  (await import('./cli/info.js')).printUnknownCommand(command);
  return 2;
}

main(process.argv.slice(2)).then(
  (code) => {
    if (code >= 0) process.exitCode = code;
  },
  (err: unknown) => {
    log.error('fatal', { error: err instanceof Error ? err.message : String(err) });
    process.exitCode = 1;
  },
);
