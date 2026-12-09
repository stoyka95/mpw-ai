import dns from 'node:dns';
import net from 'node:net';
import tls from 'node:tls';
import { loadConfig as realLoadConfig } from './config/loader.js';
import type { AccountConfig, AppConfig, Endpoint } from './config/schema.js';
import { PasswordError, getPassword as realGetPassword } from './config/secrets.js';
import { ImapBackend } from './backend/imap.js';
import { createSmtpSender, type SmtpSender } from './backend/smtp.js';
import { SPECIAL_ROLES, type SpecialRole } from './backend/special-folders.js';
import { resolveSpecialFolders, type SpecialDetail } from './backend/special-resolve.js';
import { isFolderAllowed } from './security/policy.js';
import type { MailBackend } from './backend/types.js';
import { MpwError, classifyError } from './errors.js';
import { t, type Lang } from './i18n.js';
import {
  defaultDetectDeps,
  negotiateStartTls,
  resolveEndpoints,
  type DetectDeps,
  type ResolvedEndpoints,
} from './providers/detect.js';

export type StepStatus = 'ok' | 'fail' | 'warn' | 'skip';
export interface DoctorStep {
  id: 'config' | 'provider' | 'dns' | 'tcp' | 'tls' | 'imap_login' | 'capabilities' | 'folders' | 'smtp';
  status: StepStatus;
  title: string;
  detail?: string;
  hint?: string;
}

export interface TlsProbeResult {
  ok: boolean;
  /** Node error code, e.g. ERR_TLS_CERT_ALTNAME_INVALID. */
  code?: string;
  message?: string;
}

export interface DoctorDeps {
  loadConfig(env: NodeJS.ProcessEnv): Promise<AppConfig>;
  lookup(host: string): Promise<string[]>;
  tcpProbe(host: string, port: number, timeoutMs: number): Promise<boolean>;
  tlsProbe(endpoint: Endpoint, insecure: boolean): Promise<TlsProbeResult>;
  detectDeps(): DetectDeps;
  backendFactory(accountId: string, account: AccountConfig, endpoint: Endpoint): MailBackend;
  smtpFactory(account: AccountConfig, endpoint: Endpoint): SmtpSender;
  getPassword(account: AccountConfig, env: NodeJS.ProcessEnv): Promise<string>;
}

const PROBE_TIMEOUT_MS = 3000;
const STEP_ORDER: DoctorStep['id'][] = [
  'config',
  'provider',
  'dns',
  'tcp',
  'tls',
  'imap_login',
  'capabilities',
  'folders',
  'smtp',
];
const WANTED_CAPABILITIES = ['IDLE', 'MOVE', 'UIDPLUS', 'SPECIAL-USE', 'UTF8=ACCEPT'];

// ---------------------------------------------------------------------------------------------
// Real (network) dependencies
// ---------------------------------------------------------------------------------------------

function realTcpProbe(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const finish = (ok: boolean): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

function tlsOptions(host: string, insecure: boolean): tls.ConnectionOptions {
  return { rejectUnauthorized: !insecure, ...(net.isIP(host) ? {} : { servername: host }) };
}

function toTlsResult(err: unknown): TlsProbeResult {
  const e = err as { code?: unknown; message?: unknown };
  return {
    ok: false,
    ...(typeof e.code === 'string' ? { code: e.code } : {}),
    message: typeof e.message === 'string' ? e.message : String(err),
  };
}

function realTlsProbe(endpoint: Endpoint, insecure: boolean): Promise<TlsProbeResult> {
  return new Promise((resolve) => {
    let done = false;
    const raw =
      endpoint.security === 'tls' ? undefined : net.connect({ host: endpoint.host, port: endpoint.port });
    let secure: tls.TLSSocket | undefined;
    const finish = (r: TlsProbeResult): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      secure?.destroy();
      raw?.destroy();
      resolve(r);
    };
    const timer = setTimeout(
      () => finish({ ok: false, code: 'ETIMEDOUT', message: 'timeout' }),
      PROBE_TIMEOUT_MS * 2,
    );
    const handshake = (options: tls.ConnectionOptions): void => {
      secure = tls.connect(options);
      secure.once('error', (err) => finish(toTlsResult(err)));
      secure.once('secureConnect', () => finish({ ok: true }));
    };
    if (endpoint.security === 'tls') {
      handshake({ host: endpoint.host, port: endpoint.port, ...tlsOptions(endpoint.host, insecure) });
      return;
    }
    if (!raw) return;
    raw.once('error', (err) => finish(toTlsResult(err)));
    raw.once('connect', () => {
      const socket = raw;
      negotiateStartTls(socket, endpoint.port).then(
        (ready) => {
          if (!ready) return finish({ ok: false, code: 'NO_STARTTLS', message: 'STARTTLS not offered' });
          socket.removeAllListeners('data');
          handshake({ socket, ...tlsOptions(endpoint.host, insecure) });
        },
        (err: unknown) => finish(toTlsResult(err)),
      );
    });
  });
}

export function defaultDoctorDeps(env: NodeJS.ProcessEnv = process.env): DoctorDeps {
  return {
    loadConfig: realLoadConfig,
    lookup: async (host) => (await dns.promises.lookup(host, { all: true })).map((a) => a.address),
    tcpProbe: realTcpProbe,
    tlsProbe: realTlsProbe,
    detectDeps: defaultDetectDeps,
    backendFactory: (accountId, account, endpoint) =>
      new ImapBackend({
        accountId,
        endpoint,
        username: account.username ?? account.email,
        getPassword: () => realGetPassword(account, env),
        insecureTls: account.insecureTls,
        maxConnectAttempts: 1,
      }),
    smtpFactory: (account, endpoint) =>
      createSmtpSender({
        endpoint,
        username: account.username ?? account.email,
        getPassword: () => realGetPassword(account, env),
        insecureTls: account.insecureTls,
      }),
    getPassword: realGetPassword,
  };
}

// ---------------------------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------------------------

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Explanation for a classified error: the category hint, plus a hint the error itself carries. */
function categoryHint(err: MpwError, lang: Lang): string {
  // The password could not be obtained: not a problem of the config file, so do not send the user to `init`.
  if (err instanceof PasswordError) return t('doctor.password.failed', lang);
  const base = t(`error.${err.category}`, lang);
  return err.hint && err.category === 'config' ? `${base} ${err.hint}` : base;
}

function skipStep(id: DoctorStep['id'], lang: Lang): DoctorStep {
  return { id, status: 'skip', title: t(`doctor.${id}.skip`, lang) };
}

/** The canonical host name for a certificate mismatch: the provider record's host, if it differs. */
function canonicalHost(
  resolved: ResolvedEndpoints,
  endpoint: Endpoint,
  kind: 'imap' | 'smtp',
): string | undefined {
  const host = resolved.provider?.[kind]?.host;
  return host && host.toLowerCase() !== endpoint.host.toLowerCase() ? host : undefined;
}

/** SMTP host guesses for an account without an SMTP endpoint: the provider record, `imap.` -> `smtp.`, same host. */
function guessSmtpHosts(resolved: ResolvedEndpoints): string[] {
  const fromRecord = resolved.provider?.smtp?.host;
  const swapped = resolved.imap.host.replace(/^imap(?=[.\d-])/i, 'smtp');
  return [...new Set([fromRecord, swapped, resolved.imap.host].filter((h): h is string => !!h))];
}

/** `IMAP imap.x: 993 open, 143 closed; SMTP smtp.x: 465 open, 587 closed` + which ports accepted. */
function describeProbes(
  results: { host: string; port: number; kind: 'IMAP' | 'SMTP'; open: boolean }[],
  lang: Lang,
): string {
  const groups = new Map<string, string[]>();
  for (const r of results) {
    const key = `${r.kind} ${r.host}`;
    const list = groups.get(key) ?? [];
    list.push(`${r.port} ${r.open ? t('doctor.tcp.open', lang) : t('doctor.tcp.closed', lang)}`);
    groups.set(key, list);
  }
  const perHost = [...groups].map(([key, ports]) => `${key}: ${ports.join(', ')}`).join('; ');
  const accepted = results.filter((r) => r.open).map((r) => `${r.kind} ${r.port}`);
  const summary = accepted.length > 0 ? accepted.join(', ') : t('doctor.tcp.none_open', lang);
  return `${perHost} | ${t('doctor.tcp.accepted', lang)}: ${summary}`;
}

export async function runDoctor(
  opts: { accountId?: string; lang: Lang; env?: NodeJS.ProcessEnv },
  deps: Partial<DoctorDeps> = {},
): Promise<DoctorStep[]> {
  const { lang } = opts;
  const env = opts.env ?? process.env;
  const d: DoctorDeps = { ...defaultDoctorDeps(env), ...deps };
  const steps: DoctorStep[] = [];
  const finish = (): DoctorStep[] => {
    for (const id of STEP_ORDER) {
      if (!steps.some((s) => s.id === id)) steps.push(skipStep(id, lang));
    }
    return steps;
  };

  // 1. config
  let account: AccountConfig;
  let accountId: string;
  try {
    const config = await d.loadConfig(env);
    const ids = Object.keys(config.accounts);
    accountId = opts.accountId ?? ids[0] ?? '';
    const found = config.accounts[accountId];
    if (!found) {
      throw new MpwError(
        'not_found',
        `Account "${opts.accountId ?? ''}" not found. Accounts: ${ids.join(', ')}`,
      );
    }
    account = found;
    steps.push({
      id: 'config',
      status: 'ok',
      title: t('doctor.config.ok', lang, { account: accountId, email: account.email }),
      detail: t('doctor.config.detail', lang, {
        source: config.source === 'env' ? 'env' : (config.path ?? 'file'),
        permissions: account.permissions.join(', '),
      }),
    });
  } catch (err) {
    const e = classifyError(err);
    steps.push({
      id: 'config',
      status: 'fail',
      title: t('doctor.config.fail', lang),
      detail: e.message,
      hint: e.category === 'not_found' ? t('doctor.config.hint_account', lang) : categoryHint(e, lang),
    });
    return finish();
  }

  // 2. provider + endpoints
  let resolved: ResolvedEndpoints;
  try {
    resolved = await resolveEndpoints(account, d.detectDeps());
    const providerHints: string[] = [];
    if (resolved.provider && resolved.provider.verified !== 'yes') {
      providerHints.push(t('doctor.provider.unverified', lang, { id: resolved.provider.id }));
    }
    // A host found by guessing/probing (not published by the provider or the domain) should be pinned.
    if (resolved.heuristic) {
      providerHints.push(t('doctor.provider.heuristic', lang, { host: resolved.imap.host }));
    }
    const smtp = resolved.smtp
      ? `${resolved.smtp.host}:${resolved.smtp.port} (${resolved.smtp.security})`
      : '-';
    steps.push({
      id: 'provider',
      status: 'ok',
      title: t('doctor.provider.ok', lang, {
        provider: resolved.provider?.name ?? t('doctor.provider.unknown', lang),
        detectedBy: resolved.detectedBy,
        host: resolved.imap.host,
      }),
      detail: `IMAP ${resolved.imap.host}:${resolved.imap.port} (${resolved.imap.security}), SMTP ${smtp}`,
      ...(providerHints.length > 0 ? { hint: providerHints.join(' ') } : {}),
    });
  } catch (err) {
    const e = classifyError(err);
    steps.push({
      id: 'provider',
      status: 'fail',
      title: t('doctor.provider.fail', lang),
      detail: e.message,
      hint: `${categoryHint(e, lang)} ${t('doctor.provider.hint', lang)}`,
    });
    return finish();
  }
  const { imap, smtp } = resolved;

  // 3. DNS
  const hosts = [...new Set([imap.host, ...(smtp ? [smtp.host] : [])])];
  const dnsFailures: string[] = [];
  const dnsOk: string[] = [];
  for (const host of hosts) {
    try {
      const addrs = await d.lookup(host);
      if (addrs.length === 0) throw new Error('no address');
      dnsOk.push(`${host} -> ${addrs[0]}`);
    } catch (err) {
      dnsFailures.push(`${host}: ${errorText(err)}`);
    }
  }
  if (dnsFailures.length > 0) {
    steps.push({
      id: 'dns',
      status: 'fail',
      title: t('doctor.dns.fail', lang),
      detail: dnsFailures.join('; '),
      hint: t('error.dns', lang),
    });
  } else {
    steps.push({ id: 'dns', status: 'ok', title: t('doctor.dns.ok', lang), detail: dnsOk.join('; ') });
  }

  // 4. TCP probes (993/143 and 465/587)
  let tcpOk = false;
  if (dnsFailures.length > 0) {
    steps.push(skipStep('tcp', lang));
  } else {
    // Accounts without the send permission resolve no SMTP endpoint; still probe the likely SMTP host so
    // the user sees which SMTP ports are open (useful before granting `send`).
    const smtpHosts = smtp ? [smtp.host] : guessSmtpHosts(resolved);
    const targets: { host: string; port: number; kind: 'IMAP' | 'SMTP' }[] = [
      { host: imap.host, port: 993, kind: 'IMAP' },
      { host: imap.host, port: 143, kind: 'IMAP' },
      ...smtpHosts.flatMap((host) => [
        { host, port: 465, kind: 'SMTP' as const },
        { host, port: 587, kind: 'SMTP' as const },
      ]),
    ];
    const extra = (e: Endpoint | null, kind: 'IMAP' | 'SMTP'): void => {
      if (e && !targets.some((x) => x.host === e.host && x.port === e.port)) {
        targets.push({ host: e.host, port: e.port, kind });
      }
    };
    extra(imap, 'IMAP');
    extra(smtp, 'SMTP');
    const results = await Promise.all(
      targets.map(async (x) => ({ ...x, open: await d.tcpProbe(x.host, x.port, PROBE_TIMEOUT_MS) })),
    );
    const detail = describeProbes(results, lang);
    const imapPortOpen = results.find((r) => r.host === imap.host && r.port === imap.port)?.open ?? false;
    const anyImapOpen = results.some((r) => r.kind === 'IMAP' && r.open);
    if (imapPortOpen) {
      steps.push({ id: 'tcp', status: 'ok', title: t('doctor.tcp.ok', lang, { port: imap.port }), detail });
    } else if (anyImapOpen) {
      steps.push({
        id: 'tcp',
        status: 'fail',
        title: t('doctor.tcp.wrong_port', lang, { port: imap.port }),
        detail,
        hint: t('doctor.tcp.wrong_port_hint', lang),
      });
    } else {
      steps.push({
        id: 'tcp',
        status: 'fail',
        title: t('doctor.tcp.fail', lang, { port: imap.port }),
        detail,
        hint: t('error.connection_refused', lang),
      });
    }
    tcpOk = imapPortOpen;
  }

  // 5. TLS handshake with certificate validation
  if (!tcpOk) {
    steps.push(skipStep('tls', lang));
  } else {
    const probe = await d.tlsProbe(imap, account.insecureTls);
    if (probe.ok) {
      steps.push({
        id: 'tls',
        status: account.insecureTls ? 'warn' : 'ok',
        title: t(account.insecureTls ? 'doctor.tls.warn_insecure' : 'doctor.tls.ok', lang),
        ...(account.insecureTls ? { hint: t('doctor.tls.insecure_warning', lang) } : {}),
      });
    } else {
      const mismatch =
        probe.code === 'ERR_TLS_CERT_ALTNAME_INVALID' ||
        /altnames|hostname\/ip does not match/i.test(probe.message ?? '');
      const canonical = canonicalHost(resolved, imap, 'imap');
      let hint: string;
      if (mismatch) {
        hint = canonical
          ? t('doctor.tls.mismatch_canonical', lang, { host: imap.host, canonical })
          : t('doctor.tls.mismatch', lang, { host: imap.host });
      } else if (probe.code === 'NO_STARTTLS') {
        hint = t('doctor.tls.no_starttls', lang);
      } else {
        hint = t(`error.${classifyError({ code: probe.code, message: probe.message }).category}`, lang);
      }
      steps.push({
        id: 'tls',
        status: 'fail',
        title: t('doctor.tls.fail', lang),
        ...(probe.message ? { detail: probe.message } : {}),
        hint,
      });
    }
  }

  // 6-8. IMAP login, capabilities, folders
  const tlsOk = steps.some((s) => s.id === 'tls' && s.status !== 'fail' && s.status !== 'skip');
  if (!tlsOk) {
    steps.push(skipStep('imap_login', lang), skipStep('capabilities', lang), skipStep('folders', lang));
  } else {
    const backend = d.backendFactory(accountId, account, imap);
    try {
      let caps: string[] | undefined;
      try {
        caps = await backend.capabilities();
        steps.push({
          id: 'imap_login',
          status: 'ok',
          title: t('doctor.imap_login.ok', lang, { user: account.username ?? account.email }),
        });
      } catch (err) {
        const e = classifyError(err);
        steps.push({
          id: 'imap_login',
          status: 'fail',
          title: t('doctor.imap_login.fail', lang),
          detail: e.message,
          hint: categoryHint(e, lang),
        });
      }
      if (caps === undefined) {
        steps.push(skipStep('capabilities', lang), skipStep('folders', lang));
      } else {
        const upper = new Set(caps.map((c) => c.toUpperCase()));
        const missing = WANTED_CAPABILITIES.filter((c) => !upper.has(c));
        const present = WANTED_CAPABILITIES.filter((c) => upper.has(c));
        const capHints: string[] = [];
        if (missing.length > 0) {
          capHints.push(t('doctor.capabilities.hint', lang, { missing: missing.join(', ') }));
          if (missing.includes('MOVE')) capHints.push(t('doctor.capabilities.no_move', lang));
        }
        steps.push({
          id: 'capabilities',
          status: missing.length === 0 ? 'ok' : 'warn',
          title: t(missing.length === 0 ? 'doctor.capabilities.ok' : 'doctor.capabilities.warn', lang),
          detail: `${present.map((c) => `+${c}`).join(' ')} ${missing.map((c) => `-${c}`).join(' ')}`.trim(),
          ...(capHints.length > 0 ? { hint: capHints.join(' ') } : {}),
        });
        let folders: Awaited<ReturnType<MailBackend['listFolders']>> | undefined;
        try {
          folders = await backend.listFolders();
        } catch (err) {
          const e = classifyError(err);
          steps.push({
            id: 'folders',
            status: 'fail',
            title: t('doctor.folders.fail', lang),
            detail: e.message,
            hint: categoryHint(e, lang),
          });
        }
        if (folders !== undefined) steps.push(await foldersStep(backend, folders, account, lang));
      }
    } finally {
      await backend.close().catch(() => undefined);
    }
  }

  // 9. SMTP: connect + AUTH only, never sends
  if (!smtp || !account.permissions.includes('send')) {
    // Skipped (read-only accounts never use SMTP), but the port probe above already showed the open ports.
    steps.push({ id: 'smtp', status: 'skip', title: t('doctor.smtp.none', lang) });
  } else {
    const sender = d.smtpFactory(account, smtp);
    try {
      await sender.verify();
      steps.push({
        id: 'smtp',
        status: 'ok',
        title: t('doctor.smtp.ok', lang, { host: smtp.host, port: smtp.port }),
      });
    } catch (err) {
      const e = classifyError(err);
      const canonical = e.category === 'tls_certificate' ? canonicalHost(resolved, smtp, 'smtp') : undefined;
      steps.push({
        id: 'smtp',
        status: 'fail',
        title: t('doctor.smtp.fail', lang),
        detail: e.message,
        hint: canonical
          ? t('doctor.tls.mismatch_canonical', lang, { host: smtp.host, canonical })
          : categoryHint(e, lang),
      });
    } finally {
      try {
        sender.close();
      } catch {
        /* ignore */
      }
    }
  }
  return finish();
}

const ROLE_ENV: Record<SpecialRole, string> = {
  drafts: 'MPW_FOLDER_DRAFTS',
  sent: 'MPW_FOLDER_SENT',
  trash: 'MPW_FOLDER_TRASH',
  junk: 'MPW_FOLDER_JUNK',
  archive: 'MPW_FOLDER_ARCHIVE',
};

function candidateText(c: SpecialDetail['candidates'][number], lang: Lang): string {
  return c.newest !== undefined
    ? t('doctor.folders.candidate_dated', lang, {
        path: c.path,
        count: c.messages,
        newest: c.newest.slice(0, 16).replace('T', ' '),
      })
    : t('doctor.folders.candidate', lang, { path: c.path, count: c.messages });
}

/** Folders step: special-folder resolution (chosen folder, reason, duplicates) plus the folder list. */
async function foldersStep(
  backend: MailBackend,
  folders: Awaited<ReturnType<MailBackend['listFolders']>>,
  account: AccountConfig,
  lang: Lang,
): Promise<DoctorStep> {
  const listed = folders.slice(0, 40).map((f) => f.path);
  const more = folders.length > listed.length ? ', …' : '';
  const title = t('doctor.folders.ok', lang, { count: folders.length });
  let resolution;
  try {
    resolution = await resolveSpecialFolders(backend, folders, account.folders.special ?? {}, {
      isAllowed: (path) => isFolderAllowed(account, path),
    });
  } catch (err) {
    const e = classifyError(err);
    return {
      id: 'folders',
      status: 'fail',
      title: t('doctor.folders.override_fail', lang),
      detail: e.message,
      hint: e.hint ?? categoryHint(e, lang),
    };
  }
  const { mapping, details } = resolution;
  const mapText = SPECIAL_ROLES.map((r) => {
    const d = details[r];
    return d ? `${r}=${d.chosen} (${t(`doctor.folders.reason.${d.reason}`, lang)})` : `${r}=?`;
  }).join(', ');
  const lines = [
    `${t('doctor.folders.mapping', lang)}: ${mapText} | ${t('doctor.folders.all', lang)}: ${listed.join(', ')}${more}`,
  ];
  const ambiguous: SpecialRole[] = [];
  for (const role of SPECIAL_ROLES) {
    const d = details[role];
    if (!d || d.candidates.length < 2) continue;
    lines.push(
      t('doctor.folders.candidates', lang, {
        role,
        chosen: d.chosen,
        list: d.candidates.map((c) => candidateText(c, lang)).join('; '),
      }),
    );
    if (d.reason !== 'override' && d.reason !== 'special-use') ambiguous.push(role);
  }
  const missingRoles = (['drafts', 'sent', 'trash'] as const).filter((r) => !mapping[r]);
  const hints: string[] = [];
  if (missingRoles.length > 0) {
    hints.push(t('doctor.folders.hint', lang, { missing: missingRoles.join(', ') }));
  }
  if (ambiguous.length > 0) {
    hints.push(
      t('doctor.folders.hint_multi', lang, {
        roles: ambiguous.join(', '),
        example: `${ROLE_ENV[ambiguous[0] ?? 'sent']}=<folder>`,
        key: `folders.special.${ambiguous[0] ?? 'sent'}`,
      }),
    );
  }
  return {
    id: 'folders',
    status: missingRoles.length === 0 ? 'ok' : 'warn',
    title,
    detail: lines.join('\n'),
    ...(hints.length > 0 ? { hint: hints.join(' ') } : {}),
  };
}

const SYMBOL: Record<StepStatus, string> = { ok: '✓', fail: '✗', warn: '!', skip: '-' };

export function formatDoctor(steps: DoctorStep[], lang: Lang): string {
  const lines: string[] = [];
  for (const s of steps) {
    lines.push(`${SYMBOL[s.status]} ${s.title}`);
    if (s.detail) lines.push(...s.detail.split('\n').map((l) => `    ${l}`));
    if (s.hint) lines.push(`    ${t('doctor.hint_prefix', lang)} ${s.hint}`);
  }
  const failed = steps.filter((s) => s.status === 'fail').length;
  const warned = steps.filter((s) => s.status === 'warn').length;
  lines.push('');
  lines.push(
    failed > 0
      ? t('doctor.summary.fail', lang, { count: failed })
      : warned > 0
        ? t('doctor.summary.warn', lang, { count: warned })
        : t('doctor.summary.ok', lang),
  );
  return lines.join('\n');
}
