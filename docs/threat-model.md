# Threat model

This document describes what MPW AI protects, from whom, and where its protection ends. It is written for users deciding which permissions to grant.

Heuristics reduce risk, they do not eliminate prompt injection. The real protection is that the model has no write tools by default and cannot approve sending.

## Assets

| Asset                            | Why it matters                                                          |
| -------------------------------- | ----------------------------------------------------------------------- |
| Mailbox password                 | Full access to the mailbox, often reused or tied to other services.     |
| Mailbox content                  | Private and business correspondence, password-reset mails, invoices.    |
| Your identity as a sender        | A message sent in your name is trusted by recipients.                   |
| Mailbox integrity                | Mail that is deleted, moved or flagged without your knowledge.          |
| Outbox, audit log, state dir     | Queued messages and a record of what the model did.                     |

## Actors

1. **Malicious email sender.** Anyone who can send you a message. Goal: make the model act on instructions hidden in the message (exfiltrate other mail, send mail, delete mail), or deceive you with spoofed senders.
2. **Compromised or manipulated model (prompt injection).** The model, after reading hostile content, behaves as the attacker wants. Treated as untrusted from the start.
3. **Local malware or another local user.** Code running as your user, or reading your files and environment.
4. **Malicious provider data or autoconfig.** A tampered registry entry, a hostile DNS/MX answer, or an autoconfig/SRV response that points MPW AI at an attacker's server to collect the password.

## Trust boundaries

```
 email sender  --(untrusted text)-->  mailbox  -->  MPW AI  -->  LLM / MCP client
                                                      |
 you (terminal) --- outbox approve --- outbox <-------+   (request_send only writes here)
```

- **Mailbox to model:** everything crossing it is untrusted. MPW AI cleans and labels it, but the model still reads it.
- **Model to MPW AI:** the model can only call tools that were registered for the granted permissions. Arguments are validated; folder rules, bulk limits, recipient limits and rate limits are enforced on the server side, not by the model.
- **MPW AI to outbox to SMTP:** the only path to sending crosses a human step in a separate process (`mpw-ai outbox approve`). No MCP tool can approve.
- **MPW AI to provider:** TLS with certificate validation, unless the user set `insecureTls`.

## What we protect

| Threat                                                            | Control                                                                                                  |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Injected text makes the model send mail                           | No send tool unless `send` is granted; even then `request_send` only queues, a human approves in the CLI. |
| Injected text makes the model delete mail                         | `trash` not granted by default; trash is a move only, no expunge, no permanent delete.                   |
| Injected text makes the model change or move mail                 | `organize` not granted by default.                                                                       |
| Forged sender on outgoing mail                                    | `From` is always the account address, and is re-checked against the current config at approval.         |
| Mass mailing                                                      | `maxRecipients`, `sendPerHour`, optional `allowedRecipientDomains`, 24 h expiry, content hash re-checked at approval; recipients re-validated at approval. |
| Hidden instructions in HTML or Unicode                            | Hidden elements, comments, images, zero-width, bidi and tag characters removed; counts reported.         |
| Forged content boundary                                           | Random per-response boundary; the marker string is stripped from the body before wrapping.               |
| Phishing cues                                                     | `assessment`: SPF/DKIM/DMARC (or `unknown`), Reply-To mismatch, display-name spoofing, link mismatch. `Authentication-Results` counts only from the IMAP host's own domain or `trustedAuthservIds` / `MPW_TRUSTED_AUTHSERV_IDS`; otherwise `unknown`. |
| Injection through subjects, names, snippets                       | Search `from`/`subject`, attachment names and folder names are sanitised and carry `signals`; snippets come in a separate fenced block and are skipped for flagged messages. |
| Approval by the model itself                                      | `outbox approve` needs stdin and stderr to be terminals and reads the answer from `/dev/tty`; piped input is refused (exit 2). An exclusive lock prevents double sending. |
| Hiding mail in Spam/Trash, tracing AI drafts                      | `move_messages` into Junk/Trash needs `trash`; drafts carry `X-MPW-Draft: created-by-ai-assistant`.      |
| Forged `In-Reply-To`/`References` (header injection)             | `inReplyTo` must be a single Message-ID; invalid values are rejected on input and dropped when the message is built. |
| Unpinned client version                                           | Generated snippets use `npx -y mpw-ai@<version>`.                                                        |
| Reading changes mailbox state                                     | Read-only access, no `\Seen`; no remote content is fetched, links are never opened.                      |
| Access to sensitive folders                                       | `folders.allow` / `folders.deny` enforced in every tool.                                                 |
| Stale or reused message ids                                       | Ids include `uidValidity`; a change yields a "stale id" error.                                           |
| Password at rest                                                  | Never written by MPW AI; taken from an environment variable or `passwordCommand`; plain `password` in config files is rejected. |
| Password to a wrong host                                          | TLS validation on by default; no STARTTLS downgrade; no environment switch disables validation; `insecureTls` needs explicit `imap.host` (and `smtp.host` with `send`); autodetected hosts that resolve to private/link-local addresses are refused; `doctor` suggests pinning. |
| Unnoticed activity                                                | JSONL audit log of tool calls (no message bodies).                                                       |
| Attachments                                                       | Only text types up to 256 KB are readable, through the same pipeline; nothing is written to disk or executed. |

## What we do not protect

- **Prompt injection itself.** Pattern matching is incomplete by nature and attackers can rephrase. A manipulated model can still produce misleading summaries, wrong advice or wrong tool arguments.
- **Abuse of permissions you granted.** With `draft`, a manipulated model can write misleading drafts; with `organize` or `trash`, it can hide or move mail; with `read`, it can read everything in allowed folders and put it into its own context, which your MCP client and model provider then process. Choose permissions and `folders.deny` accordingly.
- **Data you send to the model provider.** Message text you let the model read leaves your machine through the client. MPW AI does not redact personal data.
- **A careless approval.** `outbox approve` shows a summary and the message, but if you type `yes` without reading it, nothing helps.
- **Local malware, and anything running as your user.** It can read `MPW_PASSWORD` from the environment, client config files, the state directory and the outbox. A client's `env` block is plain text; use `MPW_PASSWORD_COMMAND`. The password command itself is trusted configuration and runs with your privileges.
- **Compromised mail provider or server.** MPW AI trusts what a validly authenticated server says. SPF/DKIM/DMARC verdicts come from headers added by that server.
- **Malicious provider/autoconfig data, partially.** Detection results come from DNS, public autoconfig databases and probing, and are validated with TLS, but a hostile network answer can still point to a host with a valid certificate for that host. Check the host `doctor` reports (`detectedBy`) before first use, set `MPW_PROVIDER` or explicit hosts for important mailboxes, and review pull requests that change `providers/*.json`.
- **Flaws in the MCP client or model host.** Out of our control.
- **Availability.** A hostile message can be large or odd; limits keep output small but this is not a denial-of-service defence.

## Known residual risks

- **DNS-based autodetection without pinning.** Heuristic results (MX, autoconfig, SRV, probing) are checked for non-public addresses and TLS, but a hostile answer can still name a public look-alike host with a valid certificate, and DNS is resolved again at connect time (rebinding is not fully closed). Pinning `imap.host`/`smtp.host` closes this; `doctor` hints at it.
- **Unkeyed outbox hash.** The outbox entry is protected by a plain SHA-256, not a MAC. A local attacker with write access to the state directory can rewrite an entry and its hash. Recipients and `From` are re-validated at approval, but the content is not authenticated against such an attacker.
- **Heuristics are not a guarantee.** Sanitising, `signals` and `assessment` reduce risk; they can be evaded, and very large HTML or CSS is cut or rendered by a simpler fallback.
- **Approval by a model driving a pseudo-terminal.** Software cannot reliably tell a human from a program attached to a pty. The TTY check stops piping and scripting, not an agent that allocates a terminal. Do not give the model a shell as your user.
- **`Authentication-Results` ids.** Providers whose id is not under the IMAP host's domain need an entry in `trustedAuthservIds` (the Gmail value `google.com` in the examples is unverified).

## Recommendations

1. Start with the default (`read`). Add `draft` before `send`; add `send` last, and keep sending-related limits low.
2. Use `folders.deny` for Spam, password-reset or finance folders you do not want the model to see.
3. Use a dedicated app password where the provider offers one.
4. Keep the password out of client config files: `MPW_PASSWORD_COMMAND` or `passwordEnv`.
5. Read the outbox message in full before typing `yes`, and approve only in your own terminal.
6. Pin `imap.host` (and `smtp.host`) for mailboxes that matter.
7. Review the audit log now and then.
