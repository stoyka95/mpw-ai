import { t, type Lang } from '../i18n.js';
import { getProvider, loadRegistry, type ProviderRecord } from '../providers/registry.js';
import { UsageError, type Io } from './io.js';

function pad(value: string, width: number): string {
  return value.length >= width ? value : value + ' '.repeat(width - value.length);
}

export function formatProviderTable(providers: ProviderRecord[], lang: Lang): string {
  const header = ['id', 'name', 'country', 'verified', 'supported'];
  const rows = providers.map((p) => [
    p.id,
    p.name,
    p.country.join(','),
    p.verified,
    p.supported ? t('common.yes', lang) : t('common.no', lang),
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] as string).length)));
  const line = (cells: string[]): string =>
    cells
      .map((c, i) => pad(c, widths[i] as number))
      .join('  ')
      .trimEnd();
  return [line(header), line(widths.map((w) => '-'.repeat(w))), ...rows.map(line)].join('\n');
}

export function formatProvider(p: ProviderRecord, lang: Lang): string {
  const ep = (e: ProviderRecord['imap']): string => (e ? `${e.host}:${e.port} (${e.security})` : '-');
  const tri = (v: boolean | 'unknown' | undefined): string =>
    v === undefined
      ? '-'
      : v === 'unknown'
        ? t('common.unknown', lang)
        : v
          ? t('common.yes', lang)
          : t('common.no', lang);
  const lines = [
    `${p.name} (${p.id})`,
    `${t('providers.country', lang)}: ${p.country.join(', ')}`,
    `${t('providers.domains', lang)}: ${p.match.domains.join(', ') || '-'}`,
    `${t('providers.mx', lang)}: ${p.match.mxPatterns.join(', ') || '-'}`,
    `IMAP: ${ep(p.imap)}`,
    `SMTP: ${ep(p.smtp)}`,
    `${t('providers.imap_must_be_enabled', lang)}: ${tri(p.requirements.imapMustBeEnabled)}`,
    `${t('providers.app_password', lang)}: ${tri(p.requirements.appPassword)}`,
    `OAuth: ${tri(p.requirements.oauth)}`,
    `${t('providers.supported', lang)}: ${tri(p.supported)}`,
    `${t('providers.verified', lang)}: ${p.verified}${p.verifiedAt ? ` (${p.verifiedAt})` : ''}`,
    `${t('providers.sources', lang)}: ${p.source.join(', ') || '-'}`,
    '',
    `${t('providers.notes', lang)}:`,
    p.notes[lang],
  ];
  return lines.join('\n');
}

export function runProviders(positionals: string[], lang: Lang, io: Io): number {
  const [sub, id] = positionals;
  if (sub === 'list' || sub === undefined) {
    io.out(formatProviderTable(loadRegistry(), lang));
    return 0;
  }
  if (sub === 'show') {
    if (!id) throw new UsageError('providers.show_needs_id');
    const p = getProvider(id.toLowerCase());
    if (!p) {
      io.err(
        t('providers.not_found', lang, {
          id,
          known: loadRegistry()
            .map((x) => x.id)
            .join(', '),
        }),
      );
      return 1;
    }
    io.out(formatProvider(p, lang));
    return 0;
  }
  throw new UsageError('providers.usage');
}
