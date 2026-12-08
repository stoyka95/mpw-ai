/**
 * Minimal i18n for CLI / doctor messages. Keys live in one object per language.
 * Missing keys in `cs` fall back to `en`; a missing key everywhere returns the key itself.
 */
export type Lang = 'cs' | 'en';

export function resolveLang(explicit?: string): Lang {
  const pick = (value: string | undefined): Lang | undefined => {
    const v = value?.trim().toLowerCase();
    if (!v) return undefined;
    if (v.startsWith('cs') || v.startsWith('sk')) return 'cs';
    if (v.startsWith('en')) return 'en';
    return undefined;
  };
  return pick(explicit) ?? pick(process.env['MPW_LANG']) ?? pick(process.env['LANG']) ?? 'en';
}

type Messages = Record<string, string>;

const en: Messages = {
  'error.config': 'The configuration is missing or invalid. Run `mpw-ai init` or check your config file.',
  'error.auth_failed':
    'The server rejected the login. Check the username (often the full e-mail address) and the password.',
  'error.imap_disabled':
    'IMAP access is switched off for this mailbox. Enable IMAP in the webmail or hosting settings and try again.',
  'error.app_password_required':
    'This provider requires an app-specific password instead of your normal password. Create one in your account security settings.',
  'error.oauth_required':
    'This provider only supports OAuth2 sign-in, which MPW AI does not support yet. Use a provider or account that allows password (app password) IMAP login.',
  'error.too_many_attempts':
    'The server reports too many login attempts. Wait a few minutes before trying again and make sure the password is correct.',
  'error.tls_certificate':
    "The server certificate could not be verified (wrong host name or untrusted certificate). Use the provider's canonical host name; avoid insecureTls.",
  'error.dns':
    'The server host name could not be resolved. Check the host name and your internet connection.',
  'error.connection_refused':
    'The server refused the connection. Check the host, the port and the security setting (tls / starttls).',
  'error.timeout': 'The connection timed out. Check your network, firewall and the server address.',
  'error.stale_id': 'This message id is stale (folder UIDVALIDITY changed). Search again.',
  'error.invalid_id': 'This is not a valid message id. Use an id returned by search_messages.',
  'error.permission_denied':
    'This account does not have the required permission. Grant it explicitly in the config (permissions).',
  'error.folder_denied':
    'This folder is not allowed by the folders.allow / folders.deny settings of the account.',
  'error.rate_limited': 'Too many requests in a short time. Wait a moment and try again.',
  'error.not_found': 'The requested item was not found.',
  'error.unsupported': 'This operation or provider is not supported.',
  'error.limit_exceeded': 'A configured safety limit was exceeded (recipients, size or send rate).',
  'error.unknown': 'An unexpected error occurred. Run `mpw-ai doctor` for diagnostics.',
  'cli.version': 'mpw-ai {version}',
  'cli.unknown_command': 'Unknown command: {command}',
  'cli.help':
    'MPW AI - safe-by-default MCP server for IMAP/SMTP mailboxes\n\nUsage: mpw-ai [command]\n\nCommands:\n  serve (default)   start the MCP server on stdio\n\nOptions:\n  --version, -v     print the version\n  --help, -h        show this help',
};

const cs: Messages = {
  'error.config':
    'Konfigurace chybí nebo je neplatná. Spusťte `mpw-ai init` nebo zkontrolujte konfigurační soubor.',
  'error.auth_failed':
    'Server odmítl přihlášení. Zkontrolujte uživatelské jméno (často celá e-mailová adresa) a heslo.',
  'error.imap_disabled':
    'Přístup přes IMAP je u této schránky vypnutý. Zapněte IMAP v nastavení webmailu nebo hostingu a zkuste to znovu.',
  'error.app_password_required':
    'Tento poskytovatel vyžaduje heslo aplikace místo běžného hesla. Vytvořte si ho v nastavení zabezpečení účtu.',
  'error.oauth_required':
    'Tento poskytovatel podporuje jen přihlášení přes OAuth2, které MPW AI zatím neumí. Použijte poskytovatele nebo účet, který povoluje IMAP přihlášení heslem (heslem aplikace).',
  'error.too_many_attempts':
    'Server hlásí příliš mnoho pokusů o přihlášení. Několik minut počkejte a ověřte, že je heslo správné.',
  'error.tls_certificate':
    'Certifikát serveru se nepodařilo ověřit (nesedí název serveru nebo certifikát není důvěryhodný). Použijte oficiální název serveru poskytovatele a nepoužívejte insecureTls.',
  'error.dns': 'Název serveru se nepodařilo přeložit. Zkontrolujte název serveru a připojení k internetu.',
  'error.connection_refused':
    'Server odmítl spojení. Zkontrolujte server, port a nastavení zabezpečení (tls / starttls).',
  'error.timeout': 'Spojení vypršelo. Zkontrolujte síť, firewall a adresu serveru.',
  'error.stale_id': 'Toto ID zprávy je zastaralé (změnil se UIDVALIDITY složky). Vyhledejte zprávu znovu.',
  'error.invalid_id': 'Toto není platné ID zprávy. Použijte ID vrácené nástrojem search_messages.',
  'error.permission_denied':
    'Tento účet nemá potřebné oprávnění. Přidejte ho výslovně v konfiguraci (permissions).',
  'error.folder_denied': 'Tato složka není povolena v nastavení folders.allow / folders.deny daného účtu.',
  'error.rate_limited': 'Příliš mnoho požadavků za krátkou dobu. Chvíli počkejte a zkuste to znovu.',
  'error.not_found': 'Požadovaná položka nebyla nalezena.',
  'error.unsupported': 'Tato operace nebo tento poskytovatel není podporován.',
  'error.limit_exceeded':
    'Byl překročen nastavený bezpečnostní limit (příjemci, velikost nebo počet odeslání).',
  'error.unknown': 'Došlo k neočekávané chybě. Spusťte `mpw-ai doctor` pro diagnostiku.',
  'cli.version': 'mpw-ai {version}',
  'cli.unknown_command': 'Neznámý příkaz: {command}',
  'cli.help':
    'MPW AI - bezpečný MCP server pro IMAP/SMTP schránky\n\nPoužití: mpw-ai [příkaz]\n\nPříkazy:\n  serve (výchozí)   spustí MCP server na stdio\n\nVolby:\n  --version, -v     vypíše verzi\n  --help, -h        zobrazí nápovědu',
};

export const MESSAGES: Record<Lang, Messages> = { en, cs };

export function t(key: string, lang: Lang, vars?: Record<string, string | number>): string {
  const template = MESSAGES[lang][key] ?? MESSAGES.en[key] ?? key;
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) => (name in vars ? String(vars[name]) : match));
}
