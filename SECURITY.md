# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub Security Advisories: open the repository's **Security** tab and choose **Report a vulnerability** (private vulnerability reporting). Do not open a public issue for a security problem.

Please include the version, your OS and Node.js version, the permissions enabled, and steps to reproduce. Never send real mailbox credentials or real message content; use `user@example.test` style data.

This is a small open-source project. We aim to acknowledge reports within a few days and to coordinate disclosure with you, but we do not promise a fixed response time.

## Supported versions

| Version | Supported |
| ------- | --------- |
| 0.1.x   | yes       |

Older or unreleased development snapshots are not supported.

## Scope

In scope:

- Any way for a model, or content inside an email, to cause an action that the configured permissions do not allow (for example sending without human approval, approving the outbox, permanent deletion, or reaching a denied folder).
- Bypasses of the content pipeline that put attacker-controlled text outside the untrusted-content boundary, or forge the boundary.
- Leaks of credentials (in logs, tool output, audit log, error messages, config snippets).
- Command execution through `passwordCommand` or other configuration handling, path traversal, unsafe file handling in the outbox or audit log.
- TLS validation weaknesses, including STARTTLS downgrade.
- Outbox integrity problems (approving modified or expired messages, spoofed `From`, approval without a human at a terminal, double sending).
- Trusting `Authentication-Results` from an untrusted server, or SSRF-style use of autodetection (private/link-local hosts) to reach internal services.

Out of scope:

- Prompt injection as such. Heuristics reduce risk, they do not eliminate prompt injection; a model that was granted write permissions and is manipulated into using them within those permissions is the documented limit, see [docs/threat-model.md](docs/threat-model.md).
- An attacker who already controls your user account, shell, or the machine (local malware, a malicious `passwordCommand` you configured yourself).
- Plain-text secrets that you put in a client's `env` block yourself.
- Disabling protections yourself, for example `insecureTls: true` (it requires explicit `imap.host`, and `smtp.host` when `send` is granted).
- Approval by a model that drives a pseudo-terminal (a pty) on your machine: the human-terminal check cannot prevent that; do not give a model a shell on the same account.
- A local attacker with write access to the state directory (the outbox hash is unkeyed, so a file and its hash can both be rewritten).
- Heuristic autodetection pointing at a look-alike public host when you did not pin `imap.host`.
- Vulnerabilities in your mail provider, in MCP clients, or in the language model.
- Inaccurate or unverified provider data in `providers/*.json` (please file a normal issue or PR), unless it can lead to credentials being sent to an attacker-controlled host.
- Denial of service by sending very large mailboxes or messages to yourself.
