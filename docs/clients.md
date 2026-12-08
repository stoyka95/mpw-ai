# Client setup

MPW AI runs as a local stdio MCP server. Every client below starts the same command. Until the package is published on npm, install it from GitHub (`npm install -g github:stoyka95/mpw-ai`) and use `"command": "mpw-ai", "args": []`, or build from source (`npm ci && npm run build`) and use `"command": "node", "args": ["/absolute/path/to/mpw-ai/dist/index.js"]`.

Once published on npm, the `config-snippet` templates pin the exact version (`npx -y mpw-ai@<version>`), so a later release, including a compromised one, is never started silently; upgrade by changing the version on purpose. You can generate a snippet for your address with:

```sh
mpw-ai config-snippet --client claude-desktop --email user@example.test --provider hukot
mpw-ai config-snippet --client claude-code --email user@example.test --provider hukot
mpw-ai config-snippet --client claude-code --email user@example.test --provider hukot --shell powershell
mpw-ai config-snippet --client cursor --email user@example.test
```

## Warning: `env` is plain text

Values in the `env` block of a client configuration are stored as plain text on disk, and often end up in backups and sync folders. Do not put `MPW_PASSWORD` there. Use `MPW_PASSWORD_COMMAND` so the password is fetched from a password manager when the server starts, or use file mode with `auth.passwordCommand` / `auth.passwordEnv` ([examples/config.json](../examples/config.json)).

Examples for `MPW_PASSWORD_COMMAND` (executed without a shell):
- macOS Keychain: `security find-generic-password -a user@example.test -s mpw-ai -w`
- 1Password CLI: `op read "op://Private/Mail/password"`
- Bitwarden CLI: `bw get password mail-work`
- Linux (`pass`): `pass show mail/work`

Desktop apps often start with a reduced `PATH`; use absolute paths to `mpw-ai`/`npx`/`node` and to your password manager if the server does not start.

## Claude Desktop

Edit `claude_desktop_config.json` (Settings, Developer, Edit Config opens it), then restart the app:

| OS      | Location                                                          |
| ------- | ----------------------------------------------------------------- |
| macOS   | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| Windows | `%APPDATA%\Claude\claude_desktop_config.json`                     |
| Linux   | no official Claude Desktop build; use another client below         |

```json
{
  "mcpServers": {
    "mpw-ai": {
      "command": "npx",
      "args": ["-y", "mpw-ai@0.1.0"],
      "env": {
        "MPW_EMAIL": "user@example.test",
        "MPW_PROVIDER": "hukot",
        "MPW_PASSWORD_COMMAND": "pass show mail/work"
      }
    }
  }
}
```

For several accounts, set only `"env": { "MPW_CONFIG": "/path/to/config.json" }` (or leave `env` out and use the default config path) and describe accounts in the file.

## Claude Code

```sh
claude mcp add mpw-ai -e MPW_EMAIL=user@example.test -e MPW_PROVIDER=hukot -e 'MPW_PASSWORD_COMMAND=pass show mail/work' -- npx -y mpw-ai@0.1.0
```

Check with `claude mcp list`. Scope options of `claude mcp add` (user, project, local) decide where the entry is stored; avoid project scope for anything containing credentials-related values, because project files are usually committed.

## Cursor

Put the same `mcpServers` JSON as above into `~/.cursor/mcp.json` (all projects) or `.cursor/mcp.json` (one project; do not commit it with secrets), then enable the server in Cursor's MCP settings.

## Checking and permissions

- Run `mpw-ai doctor` in a terminal with the same environment first.
- By default only the `read` tools appear. To allow more, add `"MPW_PERMISSIONS": "read,draft"` (values: `read`, `draft`, `organize`, `trash`, `send`).
- Approving queued messages is always done by a human in an interactive terminal: `mpw-ai outbox list`, `mpw-ai outbox show <id>`, `mpw-ai outbox approve <id>`. Approval reads the answer from the controlling terminal (`/dev/tty`); piping `yes` is refused (exit 2). Do not run it from a client's shell tool.
- Pin the mail server for important mailboxes (`imap.host` / `smtp.host` in the config, or `MPW_IMAP_HOST` / `MPW_SMTP_HOST`); `mpw-ai doctor` prints a hint when the host was only guessed.
- `Authentication-Results` is trusted only from the IMAP host's own domain; add other ids with `MPW_TRUSTED_AUTHSERV_IDS` (comma separated) or `trustedAuthservIds` in the config.
