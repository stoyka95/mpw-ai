# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project aims to follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Active special folder detection for mailboxes with duplicates (Hukot: `Drafts`/`Koncepty`, `Sent`/`Odeslane`, `Trash`/`Kos`): override > SPECIAL-USE > only candidate > newest message > more messages > name; cached per account. Overrides via `folders.special` / `MPW_FOLDER_DRAFTS|SENT|TRASH|JUNK|ARCHIVE`.
- `doctor` shows the chosen folder, the reason and all candidates (message count, newest date) with an override hint; a failing password command now gets its own hint instead of the generic config hint.
- Hukot provider record updated from a real user test (IMAP login works, no SPECIAL-USE, STARTTLS alternatives).

### Security

- `outbox approve` works only for a human at an interactive terminal (answer read from `/dev/tty`, piped input refused with exit 2); exclusive per-entry lock against double sending; recipients and `From` re-validated at approval; the approval view shows every invisible character and a summary next to the prompt.
- `Authentication-Results` is trusted only when its authserv-id matches the IMAP host's registrable domain or `trustedAuthservIds` / `MPW_TRUSTED_AUTHSERV_IDS`; otherwise SPF/DKIM/DMARC are `unknown`.
- Search subjects/senders, attachment names and folder names are sanitised and carry `signals`; search snippets are returned in a separate fenced block.
- Autodetection refuses private, loopback and link-local hosts; `insecureTls` requires an explicit `imap.host` (and `smtp.host` with `send`); there is no environment switch to disable TLS validation; `doctor` hints to pin the host.
- Folder deny rules cover nested paths; moving to Junk/Trash needs the `trash` permission; drafts carry `X-MPW-Draft`.
- Linear-time HTML/CSS handling with input caps (denial-of-service fix); `passwordCommand` gets a minimal environment.
- `inReplyTo` must be a single Message-ID; invalid values are rejected on input and dropped when building the message.
- Generated snippets pin the version (`npx -y mpw-ai@0.1.0`).
- `doctor` prints open IMAP/SMTP ports per host and the special-folder mapping.

## [0.1.0] - Unreleased

First development version. Not yet published on npm.

### Added

- MCP server over stdio with permission-gated tools: `list_accounts`, `account_status`, `list_folders`, `search_messages`, `get_message`, `list_attachments`, `read_attachment` (read); `create_draft` (draft); `mark_messages`, `move_messages` (organize); `trash_messages` (trash); `request_send` (send).
- Read-only by default; tools for permissions that were not granted are not registered.
- Untrusted-content pipeline: HTML to text, removal of hidden text and invisible/bidi/tag Unicode characters, link domain display, random-boundary wrapping, `assessment` (SPF/DKIM/DMARC, Reply-To mismatch, display-name spoofing, injection signals).
- Outbox with human approval outside the model: `mpw-ai outbox list|show|approve|reject`.
- Provider registry (`providers/*.json`) with `verified` and `source` fields; provider detection from domain, MX, Mozilla autoconfig, SRV and probing.
- CLI: `serve`, `init`, `doctor` (cs/en), `providers list|show`, `outbox`, `config-snippet`.
- Configuration by environment variables (single account) or JSON file (several accounts), `passwordEnv` and `passwordCommand`; plain-text passwords in files are rejected.
- Folder allow/deny rules, per-account limits, tool-call rate limit, JSONL audit log without message bodies.
- Documentation: README (en/cs), SECURITY, CONTRIBUTING, threat model, client setup guide.

### Known limitations

- No OAuth2 (Gmail and Microsoft 365 / Outlook.com via OAuth are not supported).
- Sending is plain text only: no HTML, no attachments.
- No permanent delete.
- Provider data is partly unverified.
