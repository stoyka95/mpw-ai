# MPW AI

Safe-by-default MCP server that lets an AI assistant read your IMAP/SMTP mailbox, while sending stays in your hands.

MPW AI ("MCP for Webmail") works with any standard IMAP/SMTP mailbox. It puts Czech and Slovak hosting first (Hukot, Forpsi, Wedos, Seznam). Czech version: [README.cs.md](README.cs.md).

> Status: 0.1.0, not yet published on npm. See [Installation](#installation).

## Trust boundaries

```
 +-----------+   MCP over stdio   +----------------------+   IMAP / SMTP (TLS)   +---------------+
 |    LLM    | <----------------> |        MPW AI        | <-------------------> |  your mailbox |
 | (untrusted|   only tools that  |  permission gate,    |                       +---------------+
 |  context) |   you enabled      |  sanitiser, audit    |
 +-----------+                    |          |           |
                                  |          v           |
                                  |   outbox (on disk)   |
                                  +----------+-----------+
                                             |
        - - - - - - - - - - - - - - - - - - -|- - - - - - - - - - - - - - - - -
        outside the LLM:  you run `mpw-ai outbox approve <id>` in a terminal
        (a human at an interactive terminal: shows the message, asks for "yes", then sends via SMTP)
```

- Email content is untrusted input from a stranger. It is wrapped, cleaned and flagged before the model sees it.
- Tools you did not enable are not registered at all. `tools/list` does not show them.
- `request_send` only queues a message. No MCP tool can approve or send it.

## Installation

Requires Node.js 20 or newer. The package is not published on npm yet, so install it directly from GitHub or build from source:

**Option A — install from GitHub (puts `mpw-ai` on your `PATH`):**

```sh
npm install -g github:stoyka95/mpw-ai
mpw-ai --help
```

**Option B — build from source:**

```sh
git clone https://github.com/stoyka95/mpw-ai.git
cd mpw-ai
npm ci
npm run build
npm link          # makes `mpw-ai` available on PATH (or use `node /absolute/path/to/mpw-ai/dist/index.js`)
mpw-ai --help
```

After npm publication, `npx -y mpw-ai@0.1.0` will also work without installing globally.

## Quickstart (about 60 seconds)

Replace the address and provider with your own. Print a ready snippet any time with `mpw-ai config-snippet --client claude-desktop|claude-code|cursor --email you@example.test --provider hukot` (add `--shell powershell` or `--shell cmd` on Windows).

The `env` block of a client config is stored as plain text. Do not put the password there; use `MPW_PASSWORD_COMMAND` so a password manager supplies it at start-up (executed without a shell):

| Platform / Manager | Example `MPW_PASSWORD_COMMAND`                                                 |
| ------------------ | ------------------------------------------------------------------------------ |
| macOS Keychain     | `security find-generic-password -a user@example.test -s mpw-ai -w`             |
| 1Password CLI      | `op read "op://Private/Mail/password"`                                         |
| Bitwarden CLI      | `bw get password mail-work`                                                    |
| Linux (`pass`)     | `pass show mail/work`                                                          |
| Windows            | Use `auth.passwordEnv` in `config.json` or a CLI password manager (`op`, `bw`) |

**Claude Desktop** (`claude_desktop_config.json`, see [docs/clients.md](docs/clients.md) for the location):

```json
{
  "mcpServers": {
    "mpw-ai": {
      "command": "mpw-ai",
      "args": [],
      "env": {
        "MPW_EMAIL": "user@example.test",
        "MPW_PROVIDER": "hukot",
        "MPW_PASSWORD_COMMAND": "security find-generic-password -a user@example.test -s mpw-ai -w"
      }
    }
  }
}
```

> If you did not run `npm install -g` / `npm link` (or if your desktop app has a reduced `PATH`), set `"command": "node"` and `"args": ["/absolute/path/to/mpw-ai/dist/index.js"]`.

**Claude Code:**

```sh
claude mcp add mpw-ai -e MPW_EMAIL=user@example.test -e MPW_PROVIDER=hukot -e 'MPW_PASSWORD_COMMAND=pass show mail/work' -- mpw-ai
```

**Cursor** (`~/.cursor/mcp.json` or `.cursor/mcp.json`): use the same `mcpServers` JSON as for Claude Desktop.

Then run `mpw-ai doctor` to check the connection before you ask the model anything.

## What the model can do by default

| Can do (permission `read`, on by default)                                             | Cannot do unless you enable it                  |
| ------------------------------------------------------------------------------------- | ----------------------------------------------- |
| List accounts and folders, search messages, read messages, list/read text attachments | Create drafts (`draft`)                         |
| Read without marking messages as seen                                                 | Mark or move messages (`organize`)              |
|                                                                                       | Move to trash (`trash`)                         |
|                                                                                       | Queue a message for sending (`send`)            |
|                                                                                       | Approve or send anything (no permission exists) |
|                                                                                       | Permanently delete anything (not implemented)   |

## Tools

| Tool               | Permission | What it does                                                                                       |
| ------------------ | ---------- | -------------------------------------------------------------------------------------------------- |
| `list_accounts`    | read       | Lists configured accounts (id, email, permissions, provider). Never returns passwords.             |
| `account_status`   | read       | Mini diagnostic: connection, capabilities, special-folder mapping.                                 |
| `list_folders`     | read       | Lists allowed folders with unread and total counts.                                                |
| `search_messages`  | read       | Searches by sender, recipient, subject, text, date, flags; paged, compact results.                 |
| `get_message`      | read       | Returns headers, a risk `assessment`, attachment list and the body wrapped as untrusted content.   |
| `list_attachments` | read       | Lists attachment name, type, size and id.                                                          |
| `read_attachment`  | read       | Reads one text attachment (text/\*, JSON, CSV, up to 256 KB) through the same sanitising pipeline. |
| `create_draft`     | draft      | Saves a draft in the Drafts folder. Never sends.                                                   |
| `mark_messages`    | organize   | Sets seen and/or flagged on up to 50 messages.                                                     |
| `move_messages`    | organize   | Moves up to 50 messages to another allowed folder.                                                 |
| `trash_messages`   | trash      | Moves up to 50 messages to the trash folder. Never expunges.                                       |
| `request_send`     | send       | Puts a plain-text message into the outbox as `pending_approval`. Does not send.                    |

Enable more permissions explicitly, for example `MPW_PERMISSIONS=read,draft`. Folder `allow`/`deny` rules apply to every tool, including the target of `move_messages`.

## Providers

Generated from `providers/*.json` (also: `mpw-ai providers list`, `mpw-ai providers show <id>`). `verified` means: `yes` = confirmed against a primary source and tested, `partial` = taken from a source but not confirmed end to end, `no` = no reliable source yet. Treat anything but `yes` as a starting point and run `mpw-ai doctor`.

| id         | Name                  | Country | verified | supported | Notes                                                                   |
| ---------- | --------------------- | ------- | -------- | --------- | ----------------------------------------------------------------------- |
| `active24` | Active24              | CZ      | no       | yes       | Host and ports unknown, must be probed or set manually.                 |
| `centrum`  | Centrum               | CZ      | partial  | yes       | imap.centrum.cz:993, smtp.centrum.cz:465 (also atlas.cz, volny.cz)      |
| `forpsi`   | Forpsi                | CZ, SK  | yes      | yes       | imap.forpsi.com:993, smtp.forpsi.com:465                                |
| `gmail`    | Gmail                 |         | partial  | yes       | App password or OAuth required; unverified, and OAuth is not supported. |
| `hukot`    | Hukot                 | CZ      | partial  | yes       | mail.hukot.net; IMAP 993 tested, SMTP login not yet confirmed.          |
| `icloud`   | iCloud Mail           |         | partial  | yes       | imap.mail.me.com:993, smtp.mail.me.com:587                              |
| `outlook`  | Outlook.com / Hotmail |         | no       | no        | Requires OAuth, which MPW AI does not support.                          |
| `seznam`   | Seznam                | CZ      | partial  | yes       | imap.seznam.cz:993, smtp.seznam.cz:465                                  |
| `wedos`    | Wedos                 | CZ      | partial  | yes       | Per-service hosts; set `MPW_IMAP_HOST`.                                 |

If no provider is set, MPW AI tries to detect one from the address domain, MX record, Mozilla autoconfig and SRV records, and finally probing. `doctor` tells you how it was found.

Autodetection is a convenience, not a trust anchor. Hosts found through DNS, autoconfig, SRV or probing are refused when they resolve to private, loopback or link-local addresses, and a heuristic result is logged with a warning. For a mailbox that matters, **pin the server** with `imap.host` (and `smtp.host`) in the config or `MPW_IMAP_HOST` / `MPW_SMTP_HOST`; `doctor` prints a hint whenever the host was guessed.

## Configuration

### Quick mode (one mailbox, environment only)

| Variable                                                           | Meaning                                                                  |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| `MPW_EMAIL`                                                        | Address; also the default username. Setting it selects quick mode.       |
| `MPW_USERNAME`                                                     | Optional login if it differs from the address.                           |
| `MPW_PASSWORD`                                                     | Password. Prefer `MPW_PASSWORD_COMMAND`.                                 |
| `MPW_PASSWORD_COMMAND`                                             | Command whose stdout is the password, for example `pass show mail/work`. |
| `MPW_PROVIDER`                                                     | Optional provider id (for example `hukot`); otherwise auto-detection.    |
| `MPW_IMAP_HOST`, `MPW_IMAP_PORT`, `MPW_SMTP_HOST`, `MPW_SMTP_PORT` | Manual overrides.                                                        |
| `MPW_PERMISSIONS`                                                  | Comma list: `read` (default), `draft`, `organize`, `trash`, `send`.      |
| `MPW_LANG`                                                         | `cs` or `en`, language of CLI messages.                                  |
| `MPW_CONFIG`                                                       | Path to the config file (file mode).                                     |
| `MPW_STATE_DIR`                                                    | Where the outbox and audit log live.                                     |
| `MPW_TRUSTED_AUTHSERV_IDS`                                         | Extra trusted `Authentication-Results` server ids, comma separated.      |
| `MPW_FOLDER_DRAFTS`, `_SENT`, `_TRASH`, `_JUNK`, `_ARCHIVE`        | Pin a special folder (see "Duplicate special folders").                  |

### Duplicate special folders

Some mailboxes have two sets of special folders (for example Hukot: `Drafts`/`Koncepty`, `Sent`/`Odeslane`, `Trash`/`Kos`) and no SPECIAL-USE attributes, so the name alone does not tell which one the webmail uses. MPW AI picks the active folder per role in this order: your override (`folders.special` / `MPW_FOLDER_*`), the SPECIAL-USE flag, a single candidate, otherwise among the top-level candidates the one whose newest message (highest UID, read-only, never marks anything as read) is most recent, then the one with more messages, then the name. Empty folders lose against non-empty ones. The result is cached while the server runs. `mpw-ai doctor` prints the chosen folder, the reason and every candidate with message count and newest date; if the choice is wrong, pin it, for example `MPW_FOLDER_SENT=Odeslane`. Moving mail into any Trash/Junk candidate needs the `trash` permission, not only into the chosen one.

### File mode (several accounts)

Default path: `~/.config/mpw-ai/config.json` (respects `XDG_CONFIG_HOME`), `%APPDATA%\mpw-ai\config.json` on Windows, or the path in `MPW_CONFIG`. Full example: [examples/config.json](examples/config.json).

```json
{
  "accounts": {
    "work": {
      "email": "user@example.test",
      "provider": "hukot",
      "auth": { "passwordCommand": "pass show mail/work" },
      "permissions": ["read", "draft"],
      "folders": { "allow": ["*"], "deny": ["Spam", "Junk"] }
    }
  },
  "limits": { "searchMax": 50, "bodyMaxChars": 20000, "sendPerHour": 10, "maxRecipients": 5 }
}
```

- `auth` takes exactly one of `passwordEnv` (name of an environment variable) or `passwordCommand` (a command, or an argument array, whose stdout is the password). A plain `password` field is rejected on purpose. MPW AI never writes your password to disk.
- Optional per account: `username`, `imap`/`smtp` overrides, `folders.allow`/`folders.deny`, `allowedRecipientDomains`, `trustedAuthservIds` (see below).
- Limits: `searchMax`, `bodyMaxChars` (hard cap for message bodies), `sendPerHour`, `maxRecipients`, `toolCallsPerMinute`.
- Warning: `"insecureTls": true` turns off certificate validation for that account and makes man-in-the-middle attacks possible. It is off by default and logs a warning at every start. The config is rejected unless `imap.host` is set explicitly (and `smtp.host` when the account has the `send` permission), so certificate validation can never be switched off for an auto-detected host. There is no environment variable that disables TLS validation; self-signed servers need a config file. If `doctor` reports a certificate name mismatch, prefer the provider's canonical hostname.
- `folders.special` (optional, per account: `drafts`, `sent`, `trash`, `junk`, `archive`, or env `MPW_FOLDER_DRAFTS` etc.): pins the real folder path for a role. The folder must exist, otherwise the config is rejected at use time, and it still has to pass `folders.allow`/`folders.deny`. See "Duplicate special folders".
- `trustedAuthservIds` (optional list per account, or env `MPW_TRUSTED_AUTHSERV_IDS`, comma separated): see "Security model". Example for Gmail: `"trustedAuthservIds": ["google.com"]`. Unverified: Gmail's `Authentication-Results` id is commonly `mx.google.com`, so check a real message header and adjust.

## Security model

Email content is untrusted input from a stranger. The protection is mostly structural:

- Read-only by default. Tools for permissions you did not grant are never registered.
- Sending goes through the outbox. `request_send` writes a pending record (plain text only, `From` is always the account address, recipient and hourly limits apply, entries expire after 24 hours). A human runs `mpw-ai outbox approve <id>` in an interactive terminal: it prints a summary (From, To, Cc, Subject, body length, expiry) and the message, re-checks the content hash, re-validates the recipients (limits, `allowedRecipientDomains`) and that `From` is still the account address, asks for `yes`, takes an exclusive lock so the message cannot be sent twice, sends, and stores a copy in the Sent folder. The answer is read from the controlling terminal (`/dev/tty`), never from stdin: `echo yes | mpw-ai outbox approve <id>` is refused with exit code 2 and nothing is sent. A model that can drive a pseudo-terminal is outside this guarantee, see the threat model.
- Deleting only moves to trash. There is no expunge and no permanent delete. Moving mail to the Junk or Trash folder (or anything below them) with `move_messages` also needs the `trash` permission.
- Drafts carry the header `X-MPW-Draft: created-by-ai-assistant`, so they can be recognised in the mailbox.
- Reading does not set the `\Seen` flag and loads no remote content or images.
- Message bodies are cleaned (hidden text, scripts, invisible and bidirectional Unicode characters and tag characters are removed), links show their real domain, and the result is wrapped in a random per-response boundary with a warning line.
- Each message carries an `assessment`: SPF/DKIM/DMARC from `Authentication-Results`, Reply-To mismatch, display-name spoofing and injection-pattern signals. These never block anything. `Authentication-Results` is believed only when its authserv-id equals (or is a subdomain of) the registrable domain of the IMAP host, or an entry of `trustedAuthservIds` / `MPW_TRUSTED_AUTHSERV_IDS`; otherwise spf/dkim/dmarc are `unknown` and the assessment says so. A header that arrived from the sending side cannot vouch for itself.
- Text outside the fenced body is untrusted too: search results (`from`, `subject`), attachment names and types, and folder names are sanitised (invisible characters removed, one line, length-capped) and carry `signals` when they look like injection. Search snippets are not part of the JSON; they come in a separate fenced block and are left out for messages with injection signals.
- Folder allow/deny rules apply to all tools. Message ids include `uidValidity` and go stale safely.
- TLS is validated by default. An audit log (JSONL, no message bodies) is written to the state directory.

Heuristics reduce risk, they do not eliminate prompt injection. The real protection is that the model has no write tools by default and cannot approve sending.

Things MPW AI does not protect against: a model that you gave `draft`, `organize` or `trash` rights and that is then manipulated can still create drafts, change flags or move mail; content in a message can still mislead the model into bad advice; malware on your own machine can read your environment and files. See [docs/threat-model.md](docs/threat-model.md) and [SECURITY.md](SECURITY.md).

## Doctor

```sh
mpw-ai doctor [--account <id>] [--lang cs|en]
```

Checks, with a plain-language hint for each failure: configuration, provider and how it was detected (with the resolved IMAP host and, if the host was guessed, a hint to pin it), DNS, TCP ports (it prints which IMAP and SMTP ports are open or closed per host and which accepted a connection), TLS certificate, IMAP login (wrong password, IMAP disabled, app password required, rate blocking), server capabilities, folder list and special-folder mapping (including Czech names such as Koncepty, Odeslané, Koš), and SMTP login without sending anything.

Other commands: `mpw-ai init` (guided setup, never asks for a password), `mpw-ai config-snippet`, `mpw-ai providers list|show <id>`, `mpw-ai outbox list|show|approve|reject`, `mpw-ai --version`.

## Add your provider

A provider is one JSON file in `providers/`. Copy a similar record, fill in hosts and ports, add at least one public `source` URL, and set `verified` honestly. Run `mpw-ai doctor` against a real mailbox before claiming `yes`. Details are in [CONTRIBUTING.md](CONTRIBUTING.md), or open a "provider request" issue.

## Limitations

- No OAuth2/XOAUTH2, so Gmail and Microsoft 365/Outlook.com accounts only work where an app password is allowed. Outlook.com is marked unsupported.
- Sending is plain text only: no HTML mail and no attachments.
- No permanent delete.
- Attachments: only text types up to 256 KB can be read; nothing is written to disk. PDF and Office files are not supported.
- stdio transport only; no HTTP.
- Search with non-ASCII text depends on the server. If it lacks UTF-8 search, MPW AI falls back to filtering on the client side, which is slower and limited to the newest 500 candidate messages.
- Provider data is partly unverified; see the `verified` column.

## Similar projects

MPW AI is not the only IMAP MCP server. You may prefer one of these depending on your needs:

- `ni-c/imap-mcp`: read-only by default, untrusted-content wrapping, SPF/DKIM/DMARC verdicts.
- `read-no-evil-mcp`: ML-based prompt-injection detection.
- `AgentCloak`: a proxy that filters content and redacts personal data.
- `carstenkiefer/imap-mcp`: approval step for sending.
- `jgalea/mailbox-mcp`: several providers, encrypted credentials.

Descriptions are brief and based on each project's public documentation at the time of writing; check the projects themselves for what they do today.

## License

MIT, see [LICENSE](LICENSE).
