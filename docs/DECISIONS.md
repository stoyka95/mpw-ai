# Decisions

Decisions taken where the plan was silent or where reality differed from the plan.
Format: **what** — why — alternative considered.

## Phase 0 (2026-12-08)

1. **TypeScript 6.0.3 instead of `latest` (7.0.2).** — `typescript-eslint@8.75.0` declares the peer range `typescript >=4.8.4 <6.1.0`; TS 7 would break linting. — Alternative: TS 7 without type-aware lint (rejected: weaker lint).
2. **`@modelcontextprotocol/sdk` 1.32.2 (stable 1.x)** as the plan requires.
3. **zod 4.x (4.6.7).** — The SDK accepts `zod ^3.25 || ^4.0`; v4 is the current stable line. — Alternative: zod 3.25 (rejected: older line, no benefit).
4. **npm name `mpw-ai` is available** (`npm view mpw-ai` → 404 on 2026-12-08). Package name `mpw-ai`, bins `mpw-ai` and `mpw`.
5. **Build with plain `tsc`, not `tsup`.** — No bundling is needed for a Node CLI; one tool fewer, declaration files are free, the output maps 1:1 to the source for easier audits. — Alternative: tsup (faster, but an extra build layer and a new major version 9).
6. **HTML → text: `sanitize-html`** (with `exclusiveFilter`/`transformTags`) plus a small own text renderer. — We must drop elements based on their *attributes* (inline `style` with `display:none`, `font-size:0`, …); `sanitize-html`'s `exclusiveFilter` gives the attributes of each element, which `html-to-text` does not expose. Security-focused and widely audited. — Alternative: `html-to-text` (better formatting, but no attribute-based removal).
7. **Autoconfig XML parsing: `fast-xml-parser`.** — Small, dependency-free, no XXE (it does not resolve external entities). — Alternative: regex parsing (fragile).
8. **Message-id format `m1.<base64url(JSON [account, folder, uidValidity, uid])>`.** — Opaque to the model, carries `uidValidity` for stale detection, version prefix for future changes.
9. **`get_message` returns two text content items:** JSON metadata first, fenced body second. — Keeps the untrusted text out of the JSON string escaping (easier for the model to see the fence) while metadata stays machine-readable.
10. **`MailBackend` has no expunge/delete method at all.** — Structural guarantee of "no permanent delete" instead of a runtime check.
11. **Team / process:** the work was split across sub-agents (Sonnet/Haiku) against the contracts in `docs/ARCHITECTURE.md`; the director (Opus) wrote the contracts, ran every phase gate and made the commits.

## Phase 1 (2026-12-08)

12. **`@types/node` pinned to the 22.x line (^22.20.7), not latest (26.x).** — The package supports Node >= 20; typing against the newest Node would let code use APIs missing on the supported runtimes. — Alternative: latest `@types/node` (rejected: hides compatibility bugs).
13. **`@types/mailparser` not installed.** — `mailparser@3.15.2` ships its own type definitions (`dist/cjs/index.d.ts`); `@types/mailparser@3.10.0` is a deprecated stub and 3.9.0 would shadow the bundled types. — Alternative: install the stub (rejected: pointless).
14. **Strict config schema (`z.strictObject`) for account, auth, folders, limits and the top level.** — A typo such as `permisions` or `folder.deny` must not be silently ignored in a safety-relevant config; unknown keys produce a validation error. `$schema` is the only tolerated extra top-level key. A `password` key anywhere inside an account is reported with the exact plain-password message (checked before structural validation). Permissions are normalised: deduplicated, canonical order, `read` always included. Empty `accounts` is rejected.
15. **`createServer` registers the `tools` capability even with zero tools** (`capabilities: { tools: {} }`), so `tools/list` answers `[]` instead of "method not found". `createServer` accepts an extra `opts.tools` (defaults to `TOOL_DEFINITIONS`) so tests can inject tools without touching the global registry.
16. **`ToolContext` uses minimal structural ports for `outbox` / `audit` / `rateLimiter` (`OutboxPort`, `AuditPort`, `RateLimiterPort`) until `outbox/outbox.ts`, `audit.ts` and `security/policy.ts` exist.** — Those files are written in parallel by other developers and cannot be imported yet; the real classes satisfy the ports structurally. The tools developer should switch the types to the real classes (contract section 10). `server.ts` keeps a tiny local `accountHasPermission` (same semantics as `security/policy.hasPermission`) for the same reason; replace it with the policy import.
17. **Cursor format `c1.` + base64url(JSON `[folder, uidValidity, offset]`).** — The contract fixed only the function signatures; mirrors the message-id scheme. Invalid cursors throw `MpwError('invalid_id')`.
18. **`classifyError` ignores imapflow's `executedCommand`.** — It can contain the `LOGIN` line with the password; the error text goes to the model and the logs. It also inspects the `cause` chain (5 levels) and `response`/`responseText`.
19. **`toolError` appends the English `error.<category>` hint when the error has no hint of its own** (unless the message already contains it). Hints in `src/i18n.ts` double as the human-facing explanation for the model.
20. **Phase 1 `serve` runs with `emptyContext()` (`src/serve.ts`), no config needed, zero tools.** Phase 4 replaces it with `loadConfig` + `buildContext`. `test:integration` uses `vitest.integration.config.ts` (`test-integration/`, skipped when `docker info` fails). `docs/` is in `.prettierignore` because Prettier rewrites the code blocks of the binding contract.
