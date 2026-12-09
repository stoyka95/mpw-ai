# Poskytovatelé: návody a stav ověření

Tento dokument vychází výhradně ze záznamů v adresáři `providers/` a z plánu projektu. Co zde není výslovně uvedeno, je **neověřeno**. Stav `verified` v záznamech: `yes` (ověřeno z oficiálního zdroje a otestováno přes `mpw-ai doctor`), `partial` (částečně, nebo ze zdroje třetí strany), `no` (neověřeno).

Obecný postup pro všechny poskytovatele:

1. Nastavte `MPW_EMAIL`, `MPW_PROVIDER` a heslo (`MPW_PASSWORD_COMMAND`, nebo `MPW_PASSWORD` nastavené jen v aktuální relaci terminálu).
2. Spusťte `mpw-ai doctor --lang cs`.
3. Pokud něco ověříte nebo opravíte, pošlete PR do příslušného `providers/<id>.json`.

Přehled i detail záznamu: `mpw-ai providers list`, `mpw-ai providers show <id> --lang cs`.

## Forpsi (`forpsi`, verified: yes)

- IMAP: `imap.forpsi.com`, port 993 (TLS); alternativně 143 (STARTTLS).
- SMTP: `smtp.forpsi.com`, port 465 (TLS); alternativně 587 (STARTTLS).
- Uživatelské jméno je celá e-mailová adresa.
- Zdroj: https://support.forpsi.com/kb/a3395/
- Nastavení: `MPW_EMAIL=vy@mojedomena.cz`, `MPW_PROVIDER=forpsi` (doména zákazníka nemá v registru vzor, poskytovatele je nutné zadat).
- Zapnutí IMAP: podle záznamu není nutné zapínat (`imapMustBeEnabled: false`).
- Heslo pro aplikace: neověřeno.
- Časté chyby: nezadána `MPW_PROVIDER` (autodetekce pak zkouší jiné cesty); uživatelské jméno jen jako část před zavináčem (musí být celá adresa).

## Hukot (`hukot`, verified: partial)

- Host: `mail.hukot.net` pro IMAP i SMTP, TLS na vyhrazeném portu (implicitní TLS); alternativy STARTTLS: IMAP 143, SMTP 587.
- **Ověřeno uživatelským testem příkazem `mpw-ai doctor` (2026-12-08):** hostitel se překládá, TCP porty 993, 143, 465 i 587 jsou otevřené, certifikát TLS na 993 je platný, přihlášení přes IMAP na 993/TLS funguje. Server podporuje MOVE, UIDPLUS a IDLE; **SPECIAL-USE nepodporuje**, speciální složky se proto hledají podle názvu (oddělovač `.`).
- **Zatím nepotvrzeno:** přihlášení k SMTP (AUTH), proto zůstává `verified: partial`.
- **Zdvojené složky:** některé schránky mají anglické i české složky současně (`Drafts`/`Koncepty`, `Sent`/`Odeslane`, `Trash`/`Kos`, `Spam`/`Spam.Junk E-mail`). MPW AI vybere aktivní z nich podle nejnovější zprávy; `mpw-ai doctor` ukáže volbu, důvod a všechny kandidátky. Chybnou volbu opravíte pomocí `MPW_FOLDER_DRAFTS`, `MPW_FOLDER_SENT`, `MPW_FOLDER_TRASH`, `MPW_FOLDER_JUNK`, `MPW_FOLDER_ARCHIVE` (nebo `folders.special` v konfiguraci účtu), např. `MPW_FOLDER_SENT=Odeslane`.
- Zdroje: uživatelský test příkazem `mpw-ai doctor`; tutoriály Hukotu pro Outlook 2019 (IMAP) a The Bat (IMAP), viz `providers/hukot.json`.
- Hostname MX záznamu u Hukotu není znám, proto **autodetekce Hukot nepozná**: nastavte `MPW_PROVIDER=hukot`.
- Zapnutí IMAP a heslo pro aplikace: neověřeno.
- Časté chyby: chybí `MPW_PROVIDER` (autodetekce selže); koncepty nebo odeslané končí ve „druhé“ sadě složek (připněte `MPW_FOLDER_*`); `passwordCommand` skončí chybou (spusťte ho ručně v terminálu a zkontrolujte cestu v `MPW_PASSWORD_COMMAND`).

## Wedos (`wedos`, verified: partial)

- Host je **pro každou službu jiný**: `wesX.imap.wedos.net` / `wesX.smtp.wedos.net` (X je číslo), nebo `imap.<doména>` / `smtp.<doména>` na doméně zákazníka. Nelze ho předvyplnit.
- **Nutné nastavit `MPW_IMAP_HOST`** (a při odesílání `MPW_SMTP_HOST`); jinak se zkouší jen sondování `imap.<doména>`.
- Porty: IMAP 993 (TLS) nebo 143 (STARTTLS); SMTP 465 (TLS) nebo 587 (STARTTLS).
- Staré adresy typu `smtp-12345.m67.wedos.net` jsou zastaralé.
- Zdroje: https://kb.wedos.com/en/e-mails/emails-smtp-pop3-imap/ , https://blog.wedos.com/changes-to-dns-records-for-email-services
- Zapnutí IMAP, heslo pro aplikace: neověřeno.
- Časté chyby: použití staré adresy serveru; chybějící `MPW_IMAP_HOST`; záměna wesX hostitele z jiné služby.

## Seznam (`seznam`, verified: partial)

- IMAP `imap.seznam.cz`:993 (TLS), SMTP `smtp.seznam.cz`:465 (TLS).
- Domény pro autodetekci: `seznam.cz`, `email.cz`, `post.cz`, `spoluzaci.cz`.
- Přístup přes IMAP je nutné nejdřív povolit v nastavení schránky (podle záznamu).
- Při dvoufázovém ověření pravděpodobně potřebujete heslo pro aplikace: **neověřeno**; kde ho v Seznamu vytvořit, tu neuvádíme.
- Zdroje: třetí strany (viz záznam), proto `partial`.
- Časté chyby: IMAP nepovoleno; běžné heslo místo hesla pro aplikace při dvoufázovém ověření (neověřeno).

## Centrum, Atlas, Volný (`centrum`, verified: partial)

- IMAP `imap.centrum.cz`:993 (TLS); SMTP `smtp.centrum.cz`:465 (TLS), alternativně 587 (STARTTLS).
- Záznam `providers/centrum.json` automaticky mapuje i domény `atlas.cz` a `volny.cz` na `imap.centrum.cz` / `smtp.centrum.cz`. Pokud vaše schránka vyžaduje `imap.atlas.cz`, `imap.volny.cz` nebo `smtp.volny.cz`, přepište host ručně přes `MPW_IMAP_HOST` / `MPW_SMTP_HOST`.
- Zdroj: průvodce třetí strany.
- Zapnutí IMAP a heslo pro aplikace: neověřeno.

## Active24 (`active24`, verified: no)

- Uváděný host je `email.active24.com` pro IMAP i SMTP, ale v záznamu `providers/active24.json` zatím není pevně vyplněn (`imap: null`, `smtp: null`). Nastavte proto ručně `MPW_IMAP_HOST=email.active24.com` (a při odesílání `MPW_SMTP_HOST=email.active24.com`).
- Jediný zdroj je PDF třetí strany, záznam je **neověřený**.
- Ostatní údaje (zapnutí IMAP, heslo pro aplikace): neověřeno.

## Gmail (`gmail`, verified: partial)

- IMAP `imap.gmail.com`:993 (TLS); SMTP `smtp.gmail.com`:465 (TLS), alternativně 587 (STARTTLS).
- Vyžaduje heslo pro aplikace nebo OAuth: **neověřeno**. OAuth MPW AI v MVP nepodporuje.

## iCloud Mail (`icloud`, verified: partial)

- IMAP `imap.mail.me.com`:993 (TLS); SMTP `smtp.mail.me.com`:587 (STARTTLS).
- Zda je nutné heslo pro aplikace: **neověřeno**.

## Outlook.com / Hotmail (`outlook`, verified: no)

- **V MVP nepodporováno.** Předpokládá se, že vyžaduje OAuth2 (neověřeno). Doména `outlook.com`, `hotmail.com`, `live.com` se rozpozná a skončí srozumitelnou chybou.

## Poznámka k `Authentication-Results`

Výsledky SPF/DKIM/DMARC se berou jen z hlavičky, jejíž `authserv-id` patří registrovatelné doméně IMAP serveru nebo je uvedeno v `trustedAuthservIds` (konfigurace účtu) či `MPW_TRUSTED_AUTHSERV_IDS`. Hodnoty u poskytovatelů neověřujeme; u Gmailu je např. `"trustedAuthservIds": ["google.com"]` jen neověřený příklad (id v hlavičce bývá spíše `mx.google.com`). Jinak jsou verdikty `unknown`.

## Poskytovatel není v seznamu

Autodetekce zkusí postupně: doménu e-mailu, MX záznam, Mozilla autoconfig, SRV záznamy (RFC 6186) a nakonec sondování běžných názvů hostitelů. Výsledek (`detectedBy`) uvidíte v `mpw-ai doctor`. Autodetekce je heuristika: hostitele z DNS/autoconfig/SRV/sondování, kteří míří na privátní, loopback nebo link-local adresy, odmítne, ale cizí server s platným certifikátem nevyloučí. Důležité schránky proto připněte (`imap.host`/`smtp.host` v konfiguraci nebo `MPW_IMAP_HOST`/`MPW_SMTP_HOST`); `doctor` při odhadnutém serveru vypíše radu k připnutí. `insecureTls` je možné jen s výslovně zadaným `imap.host` (a `smtp.host` u účtu s oprávněním `send`). Pokud nic nenajde, nastavte `MPW_IMAP_HOST`, `MPW_IMAP_PORT`, `MPW_SMTP_HOST`, `MPW_SMTP_PORT` ručně a pošlete záznam jako PR.
