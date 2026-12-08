import { createInterface } from 'node:readline/promises';
import type { AccountConfig } from '../config/schema.js';
import { classifyError } from '../errors.js';
import { t, type Lang } from '../i18n.js';
import { resolveEndpoints, type ResolvedEndpoints } from '../providers/detect.js';
import { buildSnippet, printSnippetWarning, snippetEnv } from './config-snippet.js';
import { optionString, type Io } from './io.js';

export interface InitDeps {
  /** Asks one question; used only for the e-mail address (the password is NEVER requested). */
  ask?(question: string): Promise<string>;
  resolve?(account: AccountConfig): Promise<ResolvedEndpoints>;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function defaultAsk(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await rl.question(question);
  } catch {
    return '';
  } finally {
    rl.close();
  }
}

export async function runInit(
  options: Record<string, string | true>,
  lang: Lang,
  io: Io,
  deps: InitDeps = {},
): Promise<number> {
  const ask = deps.ask ?? defaultAsk;
  const resolve = deps.resolve ?? ((account: AccountConfig) => resolveEndpoints(account));

  io.out(t('init.intro', lang));
  let email = optionString(options, 'email');
  if (email === undefined) email = (await ask(t('init.ask_email', lang))).trim();
  if (!EMAIL_RE.test(email)) {
    io.err(t('init.bad_email', lang, { email }));
    return 2;
  }
  const provider = optionString(options, 'provider') ?? (process.env['MPW_PROVIDER']?.trim() || undefined);

  const account: AccountConfig = {
    email,
    ...(provider ? { provider } : {}),
    auth: { passwordEnv: 'MPW_PASSWORD' },
    permissions: ['read'],
    folders: { allow: ['*'], deny: [] },
    insecureTls: false,
  };

  io.out(t('init.detecting', lang, { email }));
  let resolved: ResolvedEndpoints;
  try {
    resolved = await resolve(account);
  } catch (err) {
    const e = classifyError(err);
    io.err(t('init.failed', lang, { message: e.message }));
    io.err(t(`error.${e.category}`, lang));
    io.err(t('init.failed_hint', lang));
    return 1;
  }

  const smtp = resolved.smtp ? `${resolved.smtp.host}:${resolved.smtp.port}` : '-';
  io.out(
    t('init.detected', lang, {
      provider: resolved.provider?.name ?? t('doctor.provider.unknown', lang),
      detectedBy: resolved.detectedBy,
      imap: `${resolved.imap.host}:${resolved.imap.port} (${resolved.imap.security})`,
      smtp,
    }),
  );

  const effectiveProvider = provider ?? resolved.provider?.id;
  const input = {
    email,
    ...(effectiveProvider ? { provider: effectiveProvider } : {}),
    ...(resolved.heuristic ? { imapHost: resolved.imap.host } : {}),
  };
  io.out('');
  io.out(t('init.env_header', lang));
  for (const [key, value] of Object.entries(snippetEnv(input))) io.out(`  ${key}=${value}`);
  io.out(t('init.password_note', lang));
  io.out('');
  io.out(t('init.snippet_desktop', lang));
  io.out(buildSnippet('claude-desktop', input));
  io.out('');
  io.out(t('init.snippet_code', lang));
  io.out(buildSnippet('claude-code', input));
  io.out('');
  io.out(t('init.next', lang));
  printSnippetWarning(io, lang);
  return 0;
}
