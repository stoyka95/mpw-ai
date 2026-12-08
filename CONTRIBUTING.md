# Contributing

Thanks for helping. This project is small; keep changes focused.

## Setup

```sh
git clone <your fork>
cd mpw-ai
npm ci
npm run build
```

Requires Node.js 20 or newer.

## Tests and checks

```sh
npm run build        # tsc
npm run lint         # eslint + prettier --check
npm test             # vitest, no network, no real mailbox
npm run check:secrets
```

Tests must never open real network connections; inject dependencies instead. Optional integration tests (`npm run test:integration`) need Docker and are not required for a pull request.

## Style

- TypeScript, strict, ESM with NodeNext: relative imports end in `.js`.
- No `any` unless unavoidable (add an eslint-disable comment with the reason).
- stdout belongs to the MCP protocol. Server code logs only through `src/log.ts` (stderr). `console.*` is allowed only in `src/cli/**` and `scripts/**`.
- Code, comments, commits and docs in English. Czech text only in the files that are Czech (`README.cs.md`, `docs/*.cs.md`, Czech CLI messages).
- Format with Prettier (`npm run format`).
- Tool descriptions are read by the model: keep them accurate and short.

## Commits and pull requests

Use [Conventional Commits](https://www.conventionalcommits.org/): `feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `chore:`; for providers `feat(providers): add <name>`. Keep one topic per pull request and describe how you tested it.

Changes that add a write capability, widen permissions, or touch the content pipeline need a test and a note in [docs/threat-model.md](docs/threat-model.md) if the trust boundary changes.

## No secrets

Never commit real passwords, tokens, real addresses or real email content, including in tests, fixtures, logs and screenshots. Use `user@example.test` and the password literal `not-a-real-password`. Run `npm run check:secrets` before pushing.

## Adding a provider

Providers live in `providers/<id>.json` and are validated against `providers/schema.json`. Do not invent facts: every host and port must come from a public source.

1. Create `providers/<id>.json` (id: lowercase letters, digits, hyphens):

```json
{
  "id": "example",
  "name": "Example Hosting",
  "country": ["CZ"],
  "match": { "domains": ["example.test"], "mxPatterns": ["mx.example.test"] },
  "imap": { "host": "imap.example.test", "port": 993, "security": "tls" },
  "smtp": { "host": "smtp.example.test", "port": 465, "security": "tls" },
  "requirements": { "imapMustBeEnabled": "unknown", "appPassword": "unknown" },
  "supported": true,
  "notes": {
    "en": "What the user must enable, common errors.",
    "cs": "Co musí uživatel zapnout, časté chyby."
  },
  "verified": "partial",
  "source": ["https://example.test/help/imap-settings"],
  "verifiedAt": "2026-01-01"
}
```

2. Rules for `verified`:
   - `yes`: a primary source (the provider's own documentation) states the hosts and ports, **and** someone has run `mpw-ai doctor` successfully against a real mailbox at this provider. Say so in the pull request, without posting credentials.
   - `partial`: at least one public source, but not confirmed end to end, or only some fields confirmed.
   - `no`: no reliable source. Use `null` for hosts you do not know; do not guess.
   - `yes` and `partial` require at least one `source` URL. A record with `source: []` can only be `no`.
3. Put assumptions into `notes` explicitly.
4. Run `npm test` (the registry tests validate every record) and `node dist/index.js providers show <id>`.
5. Update the providers table in `README.md` and `README.cs.md`.

You can also open a "provider request" issue if you cannot make a pull request.
