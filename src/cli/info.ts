import { resolveLang, t } from '../i18n.js';
import { readVersion } from '../version.js';

export function printVersion(): void {
  console.log(readVersion());
}

export function printHelp(lang = resolveLang()): void {
  console.log(t('cli.help', lang));
}

export function printUnknownCommand(command: string, lang = resolveLang()): void {
  console.error(t('cli.unknown_command', lang, { command }));
  console.error(t('cli.help', lang));
}
