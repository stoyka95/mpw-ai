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
  'cli.unknown_option': 'Unknown option: {option}. Run `mpw-ai --help` for usage.',
  'cli.help':
    'MPW AI - safe-by-default MCP server for IMAP/SMTP mailboxes\n\nUsage: mpw-ai [command] [options]\n\nCommands:\n  serve (default)                start the MCP server on stdio\n  init [--email x] [--provider y]\n                                 guided setup: detect the provider, print env variables and client snippets\n  doctor [--account X] [--lang cs|en]\n                                 diagnose the connection step by step\n  providers list|show <id>       list known providers or show one record\n  outbox list|show|approve|reject [<id>]\n                                 review and approve queued outgoing messages\n  config-snippet --client claude-desktop|claude-code|cursor [--email x] [--provider y] [--shell posix|powershell|cmd]\n                                 print a ready MCP client configuration\n\nOptions:\n  --version, -v                  print the version\n  --help, -h                     show this help\n  --lang cs|en                   language of the messages\n\nExit codes: 0 ok, 1 error, 2 usage error.',
  'common.yes': 'yes',
  'common.no': 'no',
  'common.unknown': 'unknown',
  'cli.error': 'Error: {message}',
  'snippet.bad_client': 'Missing or unknown --client. Use one of: {clients}.',
  'snippet.bad_shell': 'Unknown --shell. Use one of: {shells}.',
  'snippet.warning':
    'WARNING: values in the env section of a client configuration are stored as PLAIN TEXT on disk. Never put the mailbox password there. Use MPW_PASSWORD_COMMAND (for example `pass show mail/work`) so the password is fetched from a password manager when the server starts.',
  'providers.show_needs_id': 'Usage: mpw-ai providers show <id>',
  'providers.usage': 'Usage: mpw-ai providers list | mpw-ai providers show <id>',
  'providers.not_found': 'Unknown provider "{id}". Known providers: {known}',
  'providers.country': 'Country',
  'providers.domains': 'Domains',
  'providers.mx': 'MX patterns',
  'providers.imap_must_be_enabled': 'IMAP must be enabled by the user',
  'providers.app_password': 'App password required',
  'providers.supported': 'Supported',
  'providers.verified': 'Verified',
  'providers.sources': 'Sources',
  'providers.notes': 'Notes',
  'init.intro': 'MPW AI setup. This wizard never asks for your password.',
  'init.ask_email': 'Your e-mail address: ',
  'init.bad_email': '"{email}" does not look like an e-mail address.',
  'init.detecting': 'Detecting mail servers for {email} ...',
  'init.detected': 'Provider: {provider} (found by: {detectedBy})\nIMAP: {imap}\nSMTP: {smtp}',
  'init.failed': 'Could not detect the mail servers: {message}',
  'init.failed_hint':
    'Name the provider explicitly (MPW_PROVIDER=<id>, see `mpw-ai providers list`, or `--provider <id>`) or set the server yourself (MPW_IMAP_HOST, MPW_IMAP_PORT, MPW_SMTP_HOST, MPW_SMTP_PORT).',
  'init.env_header': 'Environment variables for the MCP server:',
  'init.password_note':
    'The password is NOT part of these values: fetch it from a password manager with MPW_PASSWORD_COMMAND (replace the example), or export MPW_PASSWORD in the environment of the server.',
  'init.snippet_desktop': 'Claude Desktop / Cursor (JSON):',
  'init.snippet_code': 'Claude Code (command):',
  'init.next':
    'Next: run `mpw-ai doctor` with these variables set to check the connection. By default the assistant can only read mail.',
  'outbox.usage': 'Usage: mpw-ai outbox list | show <id> | approve <id> | reject <id>',
  'outbox.needs_id': 'Usage: mpw-ai outbox {sub} <id>',
  'outbox.empty': 'The outbox is empty.',
  'outbox.id': 'Outbox entry',
  'outbox.account': 'Account',
  'outbox.created': 'Created',
  'outbox.expires': 'Expires',
  'outbox.prompt': 'Type yes to send: ',
  'outbox.needs_tty':
    'Approval must be typed by a human in an interactive terminal (stdin and stderr must be terminals). It cannot be piped or scripted. Nothing was sent.',
  'outbox.truncated': '({n} more characters not shown — use `mpw-ai outbox show {id}`)',
  'outbox.body_chars': 'Body: {n} characters',
  'outbox.sent': 'Sent. Entry {id} is marked as sent.',
  'outbox.declined': 'Not sent (the answer was not exactly "yes"). Entry {id} is still pending.',
  'outbox.rejected': 'Entry {id} was rejected and will not be sent.',
  'doctor.hint_prefix': '->',
  'doctor.summary.ok': 'Everything looks fine.',
  'doctor.summary.warn': 'Works, with {count} warning(s).',
  'doctor.summary.fail': '{count} check(s) failed. Fix the first failed step first.',
  'doctor.config.ok': 'Configuration valid: account "{account}" <{email}>',
  'doctor.config.detail': 'Source: {source}; permissions: {permissions}',
  'doctor.config.fail': 'Configuration could not be loaded',
  'doctor.config.hint_account': 'Use --account with one of the configured account ids.',
  'doctor.config.skip': 'Configuration check skipped',
  'doctor.provider.ok': 'Provider: {provider} (found by: {detectedBy}; IMAP host: {host})',
  'doctor.provider.heuristic':
    'The server {host} was guessed (not published by the provider or the domain). Pin it with MPW_IMAP_HOST / MPW_SMTP_HOST or imap/smtp in the config so a look-alike host can never be picked.',
  'doctor.provider.unknown': 'unknown provider',
  'doctor.provider.unverified':
    'The settings of provider "{id}" are not fully verified. Please send a PR with the result of this check.',
  'doctor.provider.fail': 'Mail servers could not be determined',
  'doctor.provider.hint': 'Set MPW_PROVIDER (see `mpw-ai providers list`) or MPW_IMAP_HOST / MPW_IMAP_PORT.',
  'doctor.provider.skip': 'Provider check skipped',
  'doctor.dns.ok': 'DNS: host names resolve',
  'doctor.dns.fail': 'DNS: a host name could not be resolved',
  'doctor.dns.skip': 'DNS check skipped',
  'doctor.tcp.ok': 'TCP: IMAP port {port} is reachable',
  'doctor.tcp.wrong_port': 'TCP: IMAP port {port} is closed, but another IMAP port is open',
  'doctor.tcp.wrong_port_hint':
    'Probably a wrong port or security setting: use 993 with tls or 143 with starttls.',
  'doctor.tcp.fail': 'TCP: IMAP port {port} is not reachable',
  'doctor.tcp.skip': 'TCP check skipped',
  'doctor.tcp.open': 'open',
  'doctor.tcp.closed': 'closed',
  'doctor.tcp.accepted': 'Ports that accepted a connection',
  'doctor.tcp.none_open': 'none',
  'doctor.tls.ok': 'TLS: handshake succeeded and the certificate is valid',
  'doctor.tls.warn_insecure': 'TLS: handshake succeeded (certificate NOT verified — insecureTls enabled)',
  'doctor.tls.fail': 'TLS: the secure connection failed',
  'doctor.tls.insecure_warning':
    'insecureTls is enabled: certificates are NOT verified. Fix the host name instead and switch it off.',
  'doctor.tls.mismatch':
    'The certificate does not match the host name "{host}". Use the provider\'s official server name; do not switch on insecureTls.',
  'doctor.tls.mismatch_canonical':
    'The certificate does not match "{host}". Try the provider\'s canonical host name "{canonical}" (imap.host / MPW_IMAP_HOST) instead of disabling certificate checks.',
  'doctor.tls.no_starttls':
    'The server did not offer STARTTLS on this port. Use the tls setting on port 993 or check the port.',
  'doctor.tls.skip': 'TLS check skipped',
  'doctor.imap_login.ok': 'IMAP login succeeded ({user})',
  'doctor.imap_login.fail': 'IMAP login failed',
  'doctor.imap_login.skip': 'IMAP login skipped',
  'doctor.capabilities.ok': 'IMAP capabilities: IDLE, MOVE, UIDPLUS, SPECIAL-USE and UTF8 are available',
  'doctor.capabilities.warn': 'IMAP capabilities: some optional features are missing',
  'doctor.capabilities.hint':
    'Missing: {missing}. MPW AI still works, with fallbacks (client-side filtering, folder names instead of SPECIAL-USE).',
  'doctor.capabilities.no_move':
    'Without IMAP MOVE, move_messages and trash_messages are not supported (MPW AI never emulates MOVE with EXPUNGE).',
  'doctor.capabilities.skip': 'Capabilities skipped',
  'doctor.folders.ok': 'Folders: {count} found',
  'doctor.folders.fail': 'Folders could not be listed',
  'doctor.folders.mapping': 'Special folders',
  'doctor.folders.all': 'All folders',
  'doctor.folders.hint':
    'Special folders not found: {missing}. Moving to trash and saving drafts will not work until the folders exist.',
  'doctor.folders.skip': 'Folders skipped',
  'doctor.folders.override_fail': 'A configured special folder does not exist',
  'doctor.folders.reason.override': 'configured',
  'doctor.folders.reason.special-use': 'SPECIAL-USE flag',
  'doctor.folders.reason.only-candidate': 'only candidate',
  'doctor.folders.reason.most-recent': 'newest message',
  'doctor.folders.reason.most-messages': 'most messages',
  'doctor.folders.reason.name': 'by name',
  'doctor.folders.candidate': '{path} ({count} messages)',
  'doctor.folders.candidate_dated': '{path} ({count} messages, newest {newest})',
  'doctor.folders.candidates': '{role}: using "{chosen}", candidates: {list}',
  'doctor.folders.hint_multi':
    'Several folders qualify for: {roles}. If the choice is wrong, pin it with {example} or the config key {key}.',
  'doctor.password.failed':
    'The password could not be obtained. If you use a password command, run it manually in a terminal to see its error and check the path in MPW_PASSWORD_COMMAND (or auth.passwordCommand); otherwise check that the password environment variable is set.',
  'doctor.smtp.ok': 'SMTP: {host}:{port} accepts the login (nothing was sent)',
  'doctor.smtp.fail': 'SMTP login failed',
  'doctor.smtp.none': 'SMTP: not configured (the account has no send permission)',
  'doctor.smtp.skip': 'SMTP skipped',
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
  'cli.unknown_option': 'Neznámá volba: {option}. Použijte `mpw-ai --help` pro nápovědu.',
  'cli.help':
    'MPW AI - bezpečný MCP server pro IMAP/SMTP schránky\n\nPoužití: mpw-ai [příkaz] [volby]\n\nPříkazy:\n  serve (výchozí)                spustí MCP server na stdio\n  init [--email x] [--provider y]\n                                 průvodce: najde poskytovatele, vypíše proměnné prostředí a úryvky pro klienty\n  doctor [--account X] [--lang cs|en]\n                                 diagnostika připojení krok za krokem\n  providers list|show <id>       seznam známých poskytovatelů nebo jeden záznam\n  outbox list|show|approve|reject [<id>]\n                                 kontrola a schvalování zpráv ve frontě k odeslání\n  config-snippet --client claude-desktop|claude-code|cursor [--email x] [--provider y] [--shell posix|powershell|cmd]\n                                 vypíše hotovou konfiguraci MCP klienta\n\nVolby:\n  --version, -v                  vypíše verzi\n  --help, -h                     zobrazí nápovědu\n  --lang cs|en                   jazyk hlášení\n\nNávratové kódy: 0 v pořádku, 1 chyba, 2 chybné použití.',
  'common.yes': 'ano',
  'common.no': 'ne',
  'common.unknown': 'neznámé',
  'cli.error': 'Chyba: {message}',
  'snippet.bad_client': 'Chybí nebo je neznámé --client. Použijte jednu z hodnot: {clients}.',
  'snippet.bad_shell': 'Neznámé --shell. Použijte jednu z hodnot: {shells}.',
  'snippet.warning':
    'VAROVÁNÍ: hodnoty v sekci env v konfiguraci klienta jsou uložené jako ČITELNÝ TEXT na disku. Nikdy sem nedávejte heslo ke schránce. Použijte MPW_PASSWORD_COMMAND (například `pass show mail/work`), aby se heslo při startu serveru načetlo ze správce hesel.',
  'providers.show_needs_id': 'Použití: mpw-ai providers show <id>',
  'providers.usage': 'Použití: mpw-ai providers list | mpw-ai providers show <id>',
  'providers.not_found': 'Neznámý poskytovatel „{id}“. Známí poskytovatelé: {known}',
  'providers.country': 'Země',
  'providers.domains': 'Domény',
  'providers.mx': 'Vzory MX',
  'providers.imap_must_be_enabled': 'IMAP musí uživatel zapnout',
  'providers.app_password': 'Vyžaduje heslo aplikace',
  'providers.supported': 'Podporováno',
  'providers.verified': 'Ověřeno',
  'providers.sources': 'Zdroje',
  'providers.notes': 'Poznámky',
  'init.intro': 'Nastavení MPW AI. Průvodce se nikdy neptá na vaše heslo.',
  'init.ask_email': 'Vaše e-mailová adresa: ',
  'init.bad_email': '„{email}“ nevypadá jako e-mailová adresa.',
  'init.detecting': 'Zjišťuji poštovní servery pro {email} ...',
  'init.detected': 'Poskytovatel: {provider} (nalezeno přes: {detectedBy})\nIMAP: {imap}\nSMTP: {smtp}',
  'init.failed': 'Poštovní servery se nepodařilo zjistit: {message}',
  'init.failed_hint':
    'Uveďte poskytovatele výslovně (MPW_PROVIDER=<id>, viz `mpw-ai providers list`, nebo `--provider <id>`) nebo nastavte server ručně (MPW_IMAP_HOST, MPW_IMAP_PORT, MPW_SMTP_HOST, MPW_SMTP_PORT).',
  'init.env_header': 'Proměnné prostředí pro MCP server:',
  'init.password_note':
    'Heslo součástí těchto hodnot NENÍ: načtěte ho ze správce hesel přes MPW_PASSWORD_COMMAND (příklad upravte), nebo nastavte MPW_PASSWORD v prostředí serveru.',
  'init.snippet_desktop': 'Claude Desktop / Cursor (JSON):',
  'init.snippet_code': 'Claude Code (příkaz):',
  'init.next':
    'Dále: s nastavenými proměnnými spusťte `mpw-ai doctor` a ověřte připojení. Asistent má ve výchozím stavu jen právo číst poštu.',
  'outbox.usage': 'Použití: mpw-ai outbox list | show <id> | approve <id> | reject <id>',
  'outbox.needs_id': 'Použití: mpw-ai outbox {sub} <id>',
  'outbox.empty': 'Fronta k odeslání je prázdná.',
  'outbox.id': 'Záznam ve frontě',
  'outbox.account': 'Účet',
  'outbox.created': 'Vytvořeno',
  'outbox.expires': 'Vyprší',
  'outbox.prompt': 'Pro odeslání napište yes: ',
  'outbox.needs_tty':
    'Schválení musí napsat člověk v interaktivním terminálu (stdin i stderr musí být terminály). Nelze ho předat rourou ani skriptem. Nic nebylo odesláno.',
  'outbox.truncated': '(dalších {n} znaků se nezobrazuje — použijte `mpw-ai outbox show {id}`)',
  'outbox.body_chars': 'Tělo: {n} znaků',
  'outbox.sent': 'Odesláno. Záznam {id} je označen jako odeslaný.',
  'outbox.declined': 'Neodesláno (odpověď nebyla přesně „yes“). Záznam {id} stále čeká na schválení.',
  'outbox.rejected': 'Záznam {id} byl zamítnut a nebude odeslán.',
  'doctor.hint_prefix': '->',
  'doctor.summary.ok': 'Všechno vypadá v pořádku.',
  'doctor.summary.warn': 'Funguje, počet upozornění: {count}.',
  'doctor.summary.fail': 'Počet neúspěšných kontrol: {count}. Začněte opravou prvního neúspěšného kroku.',
  'doctor.config.ok': 'Konfigurace je platná: účet „{account}“ <{email}>',
  'doctor.config.detail': 'Zdroj: {source}; oprávnění: {permissions}',
  'doctor.config.fail': 'Konfiguraci se nepodařilo načíst',
  'doctor.config.hint_account': 'Použijte --account s některým z nastavených ID účtů.',
  'doctor.config.skip': 'Kontrola konfigurace přeskočena',
  'doctor.provider.ok': 'Poskytovatel: {provider} (nalezeno přes: {detectedBy}; IMAP server: {host})',
  'doctor.provider.heuristic':
    'Server {host} byl odhadnut (nepublikoval ho poskytovatel ani doména). Připněte ho přes MPW_IMAP_HOST / MPW_SMTP_HOST nebo imap/smtp v konfiguraci, aby nešlo omylem vybrat podobný cizí server.',
  'doctor.provider.unknown': 'neznámý poskytovatel',
  'doctor.provider.unverified':
    'Nastavení poskytovatele „{id}“ není plně ověřeno. Pošlete prosím PR s výsledkem této kontroly.',
  'doctor.provider.fail': 'Poštovní servery se nepodařilo určit',
  'doctor.provider.hint':
    'Nastavte MPW_PROVIDER (viz `mpw-ai providers list`) nebo MPW_IMAP_HOST / MPW_IMAP_PORT.',
  'doctor.provider.skip': 'Kontrola poskytovatele přeskočena',
  'doctor.dns.ok': 'DNS: názvy serverů se překládají',
  'doctor.dns.fail': 'DNS: název serveru se nepodařilo přeložit',
  'doctor.dns.skip': 'Kontrola DNS přeskočena',
  'doctor.tcp.ok': 'TCP: IMAP port {port} je dostupný',
  'doctor.tcp.wrong_port': 'TCP: IMAP port {port} je zavřený, ale jiný IMAP port je otevřený',
  'doctor.tcp.wrong_port_hint':
    'Nejspíš špatný port nebo zabezpečení: použijte 993 s tls nebo 143 se starttls.',
  'doctor.tcp.fail': 'TCP: IMAP port {port} není dostupný',
  'doctor.tcp.skip': 'Kontrola TCP přeskočena',
  'doctor.tcp.open': 'otevřený',
  'doctor.tcp.closed': 'zavřený',
  'doctor.tcp.accepted': 'Porty, které přijaly spojení',
  'doctor.tcp.none_open': 'žádný',
  'doctor.tls.ok': 'TLS: spojení navázáno a certifikát je platný',
  'doctor.tls.warn_insecure': 'TLS: spojení navázáno (certifikát NEOVĚŘEN — je zapnuté insecureTls)',
  'doctor.tls.fail': 'TLS: zabezpečené spojení se nezdařilo',
  'doctor.tls.insecure_warning':
    'Je zapnuté insecureTls: certifikáty se NEOVĚŘUJÍ. Raději opravte název serveru a volbu vypněte.',
  'doctor.tls.mismatch':
    'Certifikát nesedí na název serveru „{host}“. Použijte oficiální název serveru poskytovatele a insecureTls nezapínejte.',
  'doctor.tls.mismatch_canonical':
    'Certifikát nesedí na „{host}“. Zkuste oficiální název serveru poskytovatele „{canonical}“ (imap.host / MPW_IMAP_HOST) místo vypnutí kontroly certifikátu.',
  'doctor.tls.no_starttls':
    'Server na tomto portu nenabídl STARTTLS. Použijte nastavení tls na portu 993 nebo zkontrolujte port.',
  'doctor.tls.skip': 'Kontrola TLS přeskočena',
  'doctor.imap_login.ok': 'Přihlášení přes IMAP proběhlo ({user})',
  'doctor.imap_login.fail': 'Přihlášení přes IMAP se nezdařilo',
  'doctor.imap_login.skip': 'Přihlášení přes IMAP přeskočeno',
  'doctor.capabilities.ok': 'Schopnosti IMAP: IDLE, MOVE, UIDPLUS, SPECIAL-USE a UTF8 jsou k dispozici',
  'doctor.capabilities.warn': 'Schopnosti IMAP: některé volitelné funkce chybí',
  'doctor.capabilities.hint':
    'Chybí: {missing}. MPW AI funguje i tak, s náhradním postupem (filtrování na straně klienta, názvy složek místo SPECIAL-USE).',
  'doctor.capabilities.no_move':
    'Bez IMAP MOVE nefungují move_messages ani trash_messages (MPW AI nikdy neemuluje MOVE pomocí EXPUNGE).',
  'doctor.capabilities.skip': 'Schopnosti přeskočeny',
  'doctor.folders.ok': 'Složky: nalezeno {count}',
  'doctor.folders.fail': 'Složky se nepodařilo vypsat',
  'doctor.folders.mapping': 'Speciální složky',
  'doctor.folders.all': 'Všechny složky',
  'doctor.folders.hint':
    'Nenalezené speciální složky: {missing}. Přesun do koše a ukládání konceptů nebude fungovat, dokud složky neexistují.',
  'doctor.folders.skip': 'Složky přeskočeny',
  'doctor.folders.override_fail': 'Nastavená speciální složka neexistuje',
  'doctor.folders.reason.override': 'nastaveno ručně',
  'doctor.folders.reason.special-use': 'příznak SPECIAL-USE',
  'doctor.folders.reason.only-candidate': 'jediná kandidátka',
  'doctor.folders.reason.most-recent': 'nejnovější zpráva',
  'doctor.folders.reason.most-messages': 'nejvíc zpráv',
  'doctor.folders.reason.name': 'podle názvu',
  'doctor.folders.candidate': '{path} ({count} zpráv)',
  'doctor.folders.candidate_dated': '{path} ({count} zpráv, nejnovější {newest})',
  'doctor.folders.candidates': '{role}: použita „{chosen}“, kandidátky: {list}',
  'doctor.folders.hint_multi':
    'Více složek se hodí pro: {roles}. Pokud je volba špatná, připněte ji přes {example} nebo klíč konfigurace {key}.',
  'doctor.password.failed':
    'Heslo se nepodařilo získat. Pokud používáte příkaz pro heslo, spusťte ho ručně v terminálu a uvidíte jeho chybu; zkontrolujte cestu v MPW_PASSWORD_COMMAND (nebo auth.passwordCommand). Jinak ověřte, že je nastavena proměnná prostředí s heslem.',
  'doctor.smtp.ok': 'SMTP: {host}:{port} přijalo přihlášení (nic se neodeslalo)',
  'doctor.smtp.fail': 'Přihlášení přes SMTP se nezdařilo',
  'doctor.smtp.none': 'SMTP: není nastaveno (účet nemá právo odesílat)',
  'doctor.smtp.skip': 'SMTP přeskočeno',
};

export const MESSAGES: Record<Lang, Messages> = { en, cs };

export function t(key: string, lang: Lang, vars?: Record<string, string | number>): string {
  const template = MESSAGES[lang][key] ?? MESSAGES.en[key] ?? key;
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) => (name in vars ? String(vars[name]) : match));
}
