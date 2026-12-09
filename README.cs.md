# MPW AI

**Bezpečný MCP server pro libovolnou IMAP/SMTP schránku, s důrazem na české a slovenské hostingy (Hukot, Forpsi, Wedos, Seznam).** Připojíte schránku ke Claude Desktop, Claude Code nebo Cursoru, a model ji ve výchozím stavu smí jen číst. Odeslání pošty nikdy neschvaluje model, ale vy sami v terminálu.

_MPW_ = _MCP for Webmail_. Anglická verze: [README.md](README.md).

## Stav projektu

Balíček `mpw-ai` zatím **není publikován na npm**. Nainstalujete ho přímo z GitHubu nebo ze zdrojového kódu (viz níže). Až bude publikován na npm, bude fungovat i spuštění přes `npx -y mpw-ai@0.1.0`.

## Hranice důvěry

```
  Model (LLM)  <--- MCP (stdio) --->  MPW AI  <--- IMAP/SMTP (TLS) --->  Váš hosting
  nedůvěryhodný     jen nástroje,     - oprávnění per účet               (Hukot, Forpsi, ...)
                    které povolíte    - ohrazení obsahu pošty
                                      - audit, limity
                                      - fronta k odeslání (outbox)
                                             |
                                             v
                                      Člověk v terminálu (mimo model):
                                      mpw-ai outbox approve <id>
```

Obsah e-mailu je nedůvěryhodný vstup od cizího člověka. Model nemá k dispozici žádný nástroj, kterým by odeslání schválil: schválení existuje jen jako příkaz v příkazové řádce.

## Rychlý start za 60 sekund

Vyžaduje Node.js 20 a novější.

**Varianta A — instalace přímo z GitHubu (přidá `mpw-ai` do `PATH`):**

```bash
npm install -g github:stoyka95/mpw-ai
mpw-ai --version
```

**Varianta B — ze zdrojového kódu:**

```bash
git clone https://github.com/stoyka95/mpw-ai.git
cd mpw-ai
npm ci
npm run build
npm link          # zpřístupní příkaz `mpw-ai` v PATH (nebo použijte `node /absolutní/cesta/k/mpw-ai/dist/index.js`)
mpw-ai --version
```

**Heslo nikdy nepište do konfigurace klienta ani na příkazový řádek.** Hodnoty v sekci `env` klientů se ukládají jako čitelný text. Použijte `MPW_PASSWORD_COMMAND`; příkaz se spouští bez shellu a jeho výstup je heslo:

| Platforma / správce | Příklad `MPW_PASSWORD_COMMAND`                                         |
| ------------------- | ---------------------------------------------------------------------- |
| macOS Keychain      | `security find-generic-password -a vy@mojedomena.cz -s mpw-ai -w`      |
| 1Password CLI       | `op read "op://Private/Mail/password"`                                 |
| Bitwarden CLI       | `bw get password mail-work`                                            |
| Linux (`pass`)      | `pass show mail/work`                                                  |
| Windows             | `auth.passwordEnv` v `config.json` nebo CLI správce hesel (`op`, `bw`) |

Pokud server nemá žádný správce hesel, viz [docs/MANUAL_TEST.cs.md](docs/MANUAL_TEST.cs.md) (proměnná nastavená jen v relaci terminálu).

Hotovou konfiguraci vypíše příkaz `config-snippet` (na Windows přidejte `--shell powershell` nebo `--shell cmd`):

```bash
mpw-ai config-snippet --client claude-desktop --email vy@mojedomena.cz --provider hukot --lang cs
```

### Claude Desktop

Do `claude_desktop_config.json` (umístění viz [docs/clients.md](docs/clients.md)):

```json
{
  "mcpServers": {
    "mpw-ai": {
      "command": "mpw-ai",
      "args": [],
      "env": {
        "MPW_EMAIL": "vy@mojedomena.cz",
        "MPW_PROVIDER": "hukot",
        "MPW_PASSWORD_COMMAND": "security find-generic-password -a vy@mojedomena.cz -s mpw-ai -w"
      }
    }
  }
}
```

> Pokud jste nepoužili `npm install -g` / `npm link` (nebo má desktopová aplikace omezený `PATH`), dejte do `command` absolutní cestu k `node` a do `args` absolutní cestu k `dist/index.js`.

### Claude Code

```bash
claude mcp add mpw-ai -e MPW_EMAIL=vy@mojedomena.cz -e MPW_PROVIDER=hukot -e 'MPW_PASSWORD_COMMAND=pass show mail/work' -- mpw-ai
```

### Cursor

Stejný JSON jako pro Claude Desktop (`mcpServers` v nastavení MCP v Cursoru); vypíšete ho přes `config-snippet --client cursor`.

## Co model smí ve výchozím stavu

| Může                                                          | Nemůže                                         |
| ------------------------------------------------------------- | ---------------------------------------------- |
| vypsat účty a složky, hledat zprávy, přečíst zprávu a přílohy | vytvářet koncepty, označovat, přesouvat, mazat |
| číst textové přílohy (do 256 KB)                              | odeslat cokoli nebo schválit odeslání          |
| číst zprávu bez toho, aby se označila jako přečtená           | číst složky zakázané v nastavení účtu          |

Další schopnosti zapnete výslovně proměnnou `MPW_PERMISSIONS` (čárkou oddělený seznam): `read` (výchozí), `draft`, `organize`, `trash`, `send`. Nepovolené nástroje se vůbec neregistrují, model je v seznamu nástrojů nevidí.

## Nástroje

| Nástroj            | Oprávnění  | Co dělá                                                                     |
| ------------------ | ---------- | --------------------------------------------------------------------------- |
| `list_accounts`    | `read`     | vypíše nastavené účty (bez hesel)                                           |
| `account_status`   | `read`     | zkontroluje připojení, schopnosti serveru a mapování složek                 |
| `list_folders`     | `read`     | vypíše povolené složky s počtem zpráv                                       |
| `search_messages`  | `read`     | hledá zprávy (odesílatel, předmět, text, datum, nepřečtené, hvězdička, ...) |
| `get_message`      | `read`     | vrátí hlavičky, posouzení (`assessment`) a ohrazené tělo zprávy             |
| `list_attachments` | `read`     | vypíše přílohy (název, typ, velikost)                                       |
| `read_attachment`  | `read`     | přečte textovou přílohu, ohrazenou stejně jako tělo                         |
| `create_draft`     | `draft`    | uloží koncept do složky Koncepty, nikdy neodesílá                           |
| `mark_messages`    | `organize` | nastaví přečteno / hvězdičku                                                |
| `move_messages`    | `organize` | přesune zprávy do jiné povolené složky                                      |
| `trash_messages`   | `trash`    | přesune zprávy do koše (trvalé smazání neexistuje)                          |
| `request_send`     | `send`     | uloží zprávu do fronty k odeslání; **neodešle ji**                          |

Hromadné operace zpracují nejvýše 50 zpráv najednou.

## Poskytovatelé

Registr je v adresáři [providers/](providers/), jeden soubor JSON na poskytovatele. Sloupec `verified` říká, jak spolehlivé údaje jsou: `yes` = ověřeno z oficiálního zdroje, `partial` = částečně nebo ze zdroje třetí strany, `no` = neověřeno. Přehled příkazem `mpw-ai providers list`, detail příkazem `mpw-ai providers show hukot --lang cs`.

| ID         | Poskytovatel          | IMAP                                  | SMTP                                              | verified  |
| ---------- | --------------------- | ------------------------------------- | ------------------------------------------------- | --------- |
| `forpsi`   | Forpsi                | `imap.forpsi.com`:993 (TLS)           | `smtp.forpsi.com`:465 (TLS)                       | `yes`     |
| `hukot`    | Hukot                 | `mail.hukot.net`:993 (ověřeno testem) | `mail.hukot.net`:465 (přihlášení zatím neověřeno) | `partial` |
| `seznam`   | Seznam                | `imap.seznam.cz`:993 (TLS)            | `smtp.seznam.cz`:465 (TLS)                        | `partial` |
| `centrum`  | Centrum, Atlas, Volný | `imap.centrum.cz`:993 (TLS)           | `smtp.centrum.cz`:465 (TLS)                       | `partial` |
| `wedos`    | Wedos                 | host je pro každou službu jiný        | host je pro každou službu jiný                    | `partial` |
| `active24` | Active24              | neznámý, sondovat                     | neznámý, sondovat                                 | `no`      |
| `gmail`    | Gmail                 | `imap.gmail.com`:993 (TLS)            | `smtp.gmail.com`:465 (TLS)                        | `partial` |
| `icloud`   | iCloud Mail           | `imap.mail.me.com`:993 (TLS)          | `smtp.mail.me.com`:587 (STARTTLS)                 | `partial` |
| `outlook`  | Outlook.com           | v MVP nepodporováno                   | v MVP nepodporováno                               | `no`      |

Podrobné návody a to, co je neověřeno: [docs/providers.cs.md](docs/providers.cs.md). U poskytovatelů, kteří nemají v registru domény ani vzory MX (Hukot, Forpsi, Wedos), nastavte `MPW_PROVIDER` výslovně.

### Příklad: Hukot

Uživatelský test (`mpw-ai doctor`, 2026-12-08) potvrdil: `mail.hukot.net` se překládá, porty 993/143/465/587 jsou otevřené, certifikát na 993 je platný a přihlášení přes IMAP (993/TLS) funguje. Přihlášení k SMTP zatím potvrzeno není, proto zůstává `partial`. Server nenabízí SPECIAL-USE a některé schránky mají zdvojené složky (Drafts/Koncepty, Sent/Odeslane, Trash/Kos), viz „Zdvojené speciální složky“.

```bash
export MPW_EMAIL=vy@mojedomena.cz
export MPW_PROVIDER=hukot
export MPW_PASSWORD_COMMAND='pass show mail/hukot'
mpw-ai doctor --lang cs
```

### Příklad: Forpsi

Uživatelské jméno je celá e-mailová adresa. Údaje jsou ověřené z oficiální nápovědy Forpsi.

```bash
export MPW_EMAIL=vy@mojedomena.cz
export MPW_PROVIDER=forpsi
export MPW_PASSWORD_COMMAND='pass show mail/forpsi'
mpw-ai doctor --lang cs
```

### Příklad: Wedos

Host je pro každou službu jiný, proto ho nastavte ručně (hodnotu najdete v administraci Wedosu):

```bash
export MPW_EMAIL=vy@mojedomena.cz
export MPW_PROVIDER=wedos
export MPW_IMAP_HOST=imap.mojedomena.cz   # nebo wesX.imap.wedos.net
```

## Konfigurace

### Jedna schránka (proměnné prostředí)

| Proměnná                                                           | Význam                                                          |
| ------------------------------------------------------------------ | --------------------------------------------------------------- |
| `MPW_EMAIL`                                                        | adresa schránky                                                 |
| `MPW_USERNAME`                                                     | přihlašovací jméno, pokud se liší od adresy                     |
| `MPW_PASSWORD` nebo `MPW_PASSWORD_COMMAND`                         | heslo, nebo příkaz, jehož výstup je heslo                       |
| `MPW_PROVIDER`                                                     | ID poskytovatele (např. `hukot`); jinak autodetekce             |
| `MPW_TRUSTED_AUTHSERV_IDS`                                         | Další důvěryhodná `authserv-id`, oddělená čárkou                |
| `MPW_FOLDER_DRAFTS`, `_SENT`, `_TRASH`, `_JUNK`, `_ARCHIVE`        | ruční určení speciální složky (viz „Zdvojené speciální složky“) |
| `MPW_IMAP_HOST`, `MPW_IMAP_PORT`, `MPW_SMTP_HOST`, `MPW_SMTP_PORT` | ruční přepsání                                                  |
| `MPW_PERMISSIONS`                                                  | `read` (výchozí), `draft`, `organize`, `trash`, `send`          |
| `MPW_LANG`                                                         | `cs` nebo `en` (jazyk hlášek v terminálu)                       |
| `MPW_CONFIG`, `MPW_STATE_DIR`, `MPW_LOG_LEVEL`                     | cesta k souboru s nastavením, adresář stavu, úroveň logování    |

### Více účtů (soubor)

Soubor `~/.config/mpw-ai/config.json` (Linux, macOS), `%APPDATA%\mpw-ai\config.json` (Windows), nebo cesta v `MPW_CONFIG`. Heslo v čistém textu v souboru se odmítne.

```json
{
  "accounts": {
    "work": {
      "email": "vy@mojedomena.cz",
      "provider": "hukot",
      "auth": { "passwordEnv": "MPW_WORK_PASSWORD" },
      "permissions": ["read"],
      "folders": { "allow": ["*"], "deny": ["Spam", "Junk"] }
    }
  },
  "limits": { "searchMax": 50, "sendPerHour": 10, "maxRecipients": 5 }
}
```

`auth` je buď `passwordEnv` (název proměnné s heslem), nebo `passwordCommand`. Neplatné nebo neznámé klíče skončí srozumitelnou chybou s cestou k problémovému poli. Vypnutí ověření certifikátu (`insecureTls`) je možné jen výslovně pro konkrétní účet, jen s explicitním `imap.host` (a `smtp.host`, má-li účet oprávnění `send`), a při každém spuštění se zapíše varování. Proměnná prostředí, která by ověření TLS vypnula, neexistuje; self-signed servery vyžadují konfigurační soubor.

### Zdvojené speciální složky

Některé schránky mají dvě sady speciálních složek (např. Hukot: `Drafts`/`Koncepty`, `Sent`/`Odeslane`, `Trash`/`Kos`) a nenabízejí atributy SPECIAL-USE, takže podle názvu nepoznáte, kterou používá webmail. MPW AI vybere aktivní složku pro každou roli v tomto pořadí: ruční určení (`folders.special` v konfiguraci účtu, nebo `MPW_FOLDER_DRAFTS`, `MPW_FOLDER_SENT`, `MPW_FOLDER_TRASH`, `MPW_FOLDER_JUNK`, `MPW_FOLDER_ARCHIVE`), příznak SPECIAL-USE, jediná kandidátka, jinak mezi složkami nejvyšší úrovně ta, jejíž nejnovější zpráva (nejvyšší UID, jen čtení, nic se neoznačí jako přečtené) je nejčerstvější, potom ta s více zprávami, nakonec název. Prázdné složky prohrávají s neprázdnými. Výsledek se drží v paměti po dobu běhu serveru. `mpw-ai doctor` vypíše zvolenou složku, důvod a všechny kandidátky s počtem zpráv a datem nejnovější; je-li volba špatná, připněte ji, např. `MPW_FOLDER_SENT=Odeslane`. Přesun do kterékoli kandidátky na Koš/Spam vyžaduje oprávnění `trash`, nejen do zvolené. Ručně určená složka musí existovat a musí projít pravidly `folders.allow`/`folders.deny`.

## Bezpečnostní model

**Heuristiky snižují riziko, prompt injection neodstraní. Skutečná ochrana je v tom, že model ve výchozím stavu nemá žádné zapisovací nástroje a nemůže schválit odeslání.**

Co MPW AI dělá:

- Nástroje, které nejsou povolené, se vůbec neregistrují.
- Čtení zprávy nenastaví příznak „přečteno“ (čte se bez vedlejších účinků).
- Tělo zprávy se z HTML převede na text: odstraní se skryté prvky, komentáře, obrázky, neviditelné a řídicí znaky. Odkazy se zobrazí jako `text <doména>` a nikdy se neotevírají.
- Celé tělo je v ohrazení s náhodnou hranicí a před ním stojí věta, že jde o nedůvěryhodný obsah.
- `assessment` ke každé zprávě obsahuje SPF/DKIM/DMARC z hlavičky `Authentication-Results`, neshodu Reply-To, podezřelé zobrazované jméno a signály pokusu o injekci. Nic z toho zprávu neblokuje. Hlavičce se věří jen tehdy, když se její `authserv-id` shoduje s registrovatelnou doménou IMAP serveru (nebo je jejím poddoménou) anebo je v `trustedAuthservIds` (konfigurace účtu) či `MPW_TRUSTED_AUTHSERV_IDS` (proměnná prostředí, čárkou oddělený seznam). Jinak je spf/dkim/dmarc `unknown`. Příklad pro Gmail: `"trustedAuthservIds": ["google.com"]` (neověřeno: id v hlavičce Gmailu bývá spíše `mx.google.com`, zkontrolujte skutečnou zprávu).
- Texty mimo ohrazené tělo jsou také nedůvěryhodné: odesílatel a předmět ve výsledcích hledání, názvy a typy příloh a názvy složek se čistí (neviditelné znaky pryč, jeden řádek, omezená délka) a při podezření nesou `signals`. Úryvky (snippets) nejsou v JSON, jdou v samostatném ohrazeném bloku a u zpráv se signály injekce se vynechávají.
- Drafty nesou hlavičku `X-MPW-Draft: created-by-ai-assistant`. Přesun do složky Spam/Junk nebo Koš (i do jejích podsložek) přes `move_messages` vyžaduje oprávnění `trash`.
- `request_send` jen zapíše zprávu do fronty. Odeslání schvalujete příkazem `mpw-ai outbox approve <id>`, který musí spustit člověk v interaktivním terminálu: vypíše shrnutí (Od, Komu, Kopie, Předmět, délka těla, platnost) a zprávu, ověří kontrolní součet, znovu zkontroluje příjemce (limity, `allowedRecipientDomains`) i to, že `From` je stále adresa účtu, a vyžaduje napsání `yes`. Odpověď se čte z řídicího terminálu (`/dev/tty`), ne ze stdin: `echo yes | mpw-ai outbox approve <id>` se odmítne s kódem 2 a nic se neodešle. Výlučný zámek brání dvojímu odeslání. Model, který umí ovládat pseudo-terminál, mimo tuto záruku zůstává (viz model hrozeb). Zpráva čeká nejvýše 24 hodin, odesílá se jen text (bez HTML a příloh) a od vaší adresy.
- Limity příjemců a odesílání za hodinu, omezení složek, audit log bez těl zpráv, trvalé mazání neexistuje.

Co MPW AI **nezaručuje**:

- Rozpoznávání injekce je heuristické. Útočník může formulovat pokyn tak, že žádný vzor nezachytí. Posouzení je upozornění, ne záruka.
- Model s oprávněním `read` může obsah zprávy zopakovat nebo shrnout; pokud mu v téže relaci dáte další nástroje (jiné MCP servery), může je zneužít pokyn ukrytý ve zprávě.
- Hodnoty `env` v konfiguraci klienta jsou na disku čitelné.
- Projekt nebyl nezávisle auditován.

## Autodetekce a připnutí serveru

Autodetekce (doména, MX, autoconfig, SRV, sondování) je pohodlí, ne záruka. Hostitelé nalezení přes DNS nebo autoconfig se u heuristických výsledků odmítnou, pokud míří na privátní, loopback nebo link-local adresy, a každý heuristický výsledek se zapíše jako varování. U důležité schránky **server připněte**: `imap.host` (a `smtp.host`) v konfiguraci nebo `MPW_IMAP_HOST` / `MPW_SMTP_HOST`. `doctor` na odhadnutý server upozorní.

## Diagnostika: `doctor`

```bash
mpw-ai doctor --lang cs
mpw-ai doctor --account work --lang cs
```

Příkaz projde krok za krokem: načtení konfigurace, určení poskytovatele (čím byl nalezen a jaký IMAP server se použil; byl-li server jen odhadnut, doctor doporučí ho připnout), DNS, TCP porty (po hostitelích vypíše, které porty IMAP a SMTP jsou otevřené nebo zavřené, a které přijaly spojení), TLS certifikát, přihlášení přes IMAP, schopnosti serveru, složky (vč. mapování speciálních složek) a (pokud má účet oprávnění `send`) přihlášení k SMTP bez odeslání. Každý neúspěšný krok má radu, co dělat. Návratový kód je 1, pokud některý krok selhal. Heslo se nikdy nevypisuje.

## Přidání poskytovatele

1. Spusťte `mpw-ai doctor` na své schránce.
2. Zkopírujte nejbližší soubor v [providers/](providers/), upravte ho podle schématu `providers/schema.json` a uveďte `source` (odkaz na nápovědu poskytovatele) a `verified`.
3. Pošlete pull request. Co nejste schopni ověřit, označte `partial` nebo `no`.

## Omezení

- Bez OAuth2: funguje jen přihlášení jménem a heslem (nebo heslem pro aplikace). Outlook.com není v MVP podporován.
- Odesílají se jen čisté textové zprávy, bez HTML a bez příloh.
- Přílohy se čtou jen textové (do 256 KB); PDF a DOCX ne. Na disk se nic nezapisuje.
- Hledání s diakritikou: pokud server nepodporuje UTF-8 SEARCH, filtrují se obálky zpráv na straně klienta (nejnovějších 500, jen předmět a adresy, ne tělo).
- Poskytovatelé s `verified` jiným než `yes` mohou mít chybné údaje; SMTP přihlášení u Hukotu zatím není potvrzeno.

## Podobné projekty

Existují i jiné MCP servery pro IMAP, například `ni-c/imap-mcp`, `read-no-evil-mcp`, `AgentCloak`, `carstenkiefer/imap-mcp` a `jgalea/mailbox-mcp`. Liší se výchozím nastavením, detekcí injekce i způsobem schvalování odeslání. Pročtěte si je a vyberte, co sedí vašemu použití. MPW AI se zaměřuje na autodetekci a registr poskytovatelů s českými a slovenskými hostingy, na `doctor` s českými hláškami a na schvalování odeslání mimo model.

## Licence

MIT, viz [LICENSE](LICENSE).
