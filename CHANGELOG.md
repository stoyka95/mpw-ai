# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project aims to follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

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
