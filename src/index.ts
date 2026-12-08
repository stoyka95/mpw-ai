#!/usr/bin/env node
import { parseArgs } from './cli/args.js';
import { consoleIo, UsageError } from './cli/io.js';
import { classifyError } from './errors.js';
import { resolveLang, t, type Lang } from './i18n.js';
import { log } from './log.js';

const ALLOWED_OPTIONS: Record<string, ReadonlySet<string>> = {
  serve: new Set(['lang', 'help', 'version']),
  init: new Set(['lang', 'help', 'version', 'email', 'provider']),
  doctor: new Set(['lang', 'help', 'version', 'account']),
  providers: new Set(['lang', 'help', 'version']),
  outbox: new Set(['lang', 'help', 'version']),
  'config-snippet': new Set(['lang', 'help', 'version', 'client', 'email', 'provider', 'shell']),
};

/** Exit codes: 0 ok, 1 error, 2 usage error. Returns -1 when the process must keep running (serve). */
async function main(argv: string[]): Promise<number> {
  const { command, positionals, options } = parseArgs(argv);
  const langOpt = options['lang'];
  const lang: Lang = resolveLang(typeof langOpt === 'string' ? langOpt : undefined);
  const info = await import('./cli/info.js');

  if (options['version']) {
    info.printVersion();
    return 0;
  }
  if (options['help'] || command === 'help') {
    info.printHelp(lang);
    return 0;
  }

  const effectiveCommand = command ?? 'serve';
  const allowed = ALLOWED_OPTIONS[effectiveCommand];
  if (allowed) {
    const unknown = Object.keys(options).filter((k) => !allowed.has(k));
    if (unknown.length > 0) {
      consoleIo.err(t('cli.unknown_option', lang, { option: `--${unknown[0]}` }));
      return 2;
    }
  }

  try {
    switch (command) {
      case undefined:
      case 'serve': {
        const { serve } = await import('./serve.js');
        await serve();
        return -1; // keep running; the transport closes the process
      }
      case 'init':
        return await (await import('./cli/init.js')).runInit(options, lang, consoleIo);
      case 'doctor':
        return await (await import('./cli/doctor.js')).runDoctorCli(options, lang, consoleIo);
      case 'providers':
        return (await import('./cli/providers.js')).runProviders(positionals, lang, consoleIo);
      case 'outbox':
        return await (await import('./cli/outbox.js')).runOutbox(positionals, lang, consoleIo);
      case 'config-snippet':
        return (await import('./cli/config-snippet.js')).runConfigSnippet(options, lang, consoleIo);
      default:
        info.printUnknownCommand(command, lang);
        return 2;
    }
  } catch (err) {
    if (err instanceof UsageError) {
      consoleIo.err(t(err.key, lang, err.vars));
      return 2;
    }
    if (command === undefined || command === 'serve') throw err;
    const e = classifyError(err);
    consoleIo.err(t('cli.error', lang, { message: e.message }));
    const hint = e.hint ?? t(`error.${e.category}`, lang);
    if (hint) consoleIo.err(hint);
    return 1;
  }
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
