import { MpwError } from '../errors.js';
import {
  SPECIAL_ROLES,
  findSpecialCandidates,
  folderDepth,
  isSelectableFolder,
  specialUseOf,
  type SpecialRole,
} from './special-folders.js';
import type { FolderInfo, MailBackend } from './types.js';

export type SpecialReason =
  'override' | 'special-use' | 'only-candidate' | 'most-recent' | 'most-messages' | 'name';

export interface SpecialCandidateInfo {
  path: string;
  /** Message count from STATUS (0 when it could not be read). */
  messages: number;
  /** ISO date of the message with the highest UID (header Date, else INTERNALDATE). */
  newest?: string;
}

export interface SpecialDetail {
  chosen: string;
  reason: SpecialReason;
  candidates: SpecialCandidateInfo[];
}

export type SpecialOverrides = Partial<Record<SpecialRole, string>>;

export interface SpecialResolution {
  mapping: Partial<Record<SpecialRole, string>>;
  details: Partial<Record<SpecialRole, SpecialDetail>>;
  /**
   * EVERY candidate per role (not capped, not probed) plus the chosen/override folder. Safety gates (trash/junk
   * permission) must use all of them, not only the chosen one.
   */
  allCandidates: Record<SpecialRole, string[]>;
}

export interface ResolveOptions {
  /**
   * Folder policy check. Candidates the policy denies are never probed (their messages are not read) and lose
   * against allowed ones; when none is allowed the name default is returned so the caller reports `folder_denied`.
   */
  isAllowed?: (path: string) => boolean;
}

/** At most this many candidates per role are probed (one STATUS + one envelope fetch each). */
export const MAX_PROBED_CANDIDATES = 6;

function findOverride(folders: FolderInfo[], role: SpecialRole, wanted: string): string {
  const usable = folders.filter(isSelectableFolder);
  const exact = usable.find((f) => f.path === wanted);
  if (exact) return exact.path;
  const ci = usable.filter((f) => f.path.toLowerCase() === wanted.toLowerCase());
  if (ci.length === 1 && ci[0]) return ci[0].path;
  throw new MpwError('config', `The configured ${role} folder "${wanted.slice(0, 200)}" does not exist.`, {
    hint: `Check folders.special.${role} / MPW_FOLDER_${role.toUpperCase()}; \`mpw-ai doctor\` lists all folders.`,
  });
}

/** Date of the newest message (highest UID) of a folder; read-only (search + envelope, never \Seen). */
async function newestDate(backend: MailBackend, path: string): Promise<string | undefined> {
  try {
    const found = await backend.search(path, {});
    const uid = found.uids.reduce<number | undefined>(
      (max, u) => (max === undefined || u > max ? u : max),
      undefined,
    );
    if (uid === undefined) return undefined;
    const [env] = await backend.fetchEnvelopes(path, [uid]);
    if (env?.date !== undefined && !Number.isNaN(Date.parse(env.date))) return env.date;
  } catch {
    // An unreadable folder simply has no date.
  }
  return undefined;
}

async function probe(backend: MailBackend, path: string): Promise<SpecialCandidateInfo> {
  let messages: number;
  try {
    messages = (await backend.folderStatus(path)).messages;
  } catch {
    return { path, messages: 0 };
  }
  if (messages <= 0) return { path, messages: 0 };
  const newest = await newestDate(backend, path);
  return newest === undefined ? { path, messages } : { path, messages, newest };
}

function pickAmong(
  probed: SpecialCandidateInfo[],
  depthOf: (path: string) => number,
): { chosen: string; reason: SpecialReason } {
  const first = probed[0];
  if (!first) throw new Error('pickAmong needs at least one candidate');
  const minDepth = Math.min(...probed.map((c) => depthOf(c.path)));
  let pool = probed.filter((c) => depthOf(c.path) === minDepth);
  // Only when every top-level candidate is empty do deeper ones take part.
  if (pool.every((c) => c.messages === 0) && probed.some((c) => c.messages > 0)) pool = probed;
  const nonEmpty = pool.filter((c) => c.messages > 0);
  const byOrder = pool[0] ?? first;
  if (nonEmpty.length === 0) return { chosen: byOrder.path, reason: 'name' };
  const only = nonEmpty[0];
  if (nonEmpty.length === 1 && only) return { chosen: only.path, reason: 'most-messages' };

  // Candidates without a readable date count as older than any dated one.
  const dated = nonEmpty
    .filter((c) => c.newest !== undefined)
    .map((c) => ({ c, time: Date.parse(c.newest ?? '') }))
    .sort((x, y) => y.time - x.time);
  const top = dated[0];
  if (top && (dated[1] === undefined || top.time > dated[1].time)) {
    return { chosen: top.c.path, reason: 'most-recent' };
  }
  const maxMessages = Math.max(...nonEmpty.map((c) => c.messages));
  const most = nonEmpty.filter((c) => c.messages === maxMessages);
  const mostFirst = most[0];
  if (most.length === 1 && mostFirst) return { chosen: mostFirst.path, reason: 'most-messages' };
  return { chosen: (mostFirst ?? byOrder).path, reason: 'name' };
}

/**
 * Chooses the ACTIVE special folder per role, also when a mailbox has duplicates (`Sent` + `Odeslane`).
 * Order: override (must exist, else MpwError('config')) > SPECIAL-USE flag > only candidate > among the
 * shallowest candidates the one whose newest message is most recent > the one with more messages > name default.
 * Empty folders lose against non-empty ones. Read-only; at most MAX_PROBED_CANDIDATES per role are probed.
 */
export async function resolveSpecialFolders(
  backend: MailBackend,
  folders: FolderInfo[],
  overrides: SpecialOverrides = {},
  options: ResolveOptions = {},
): Promise<SpecialResolution> {
  const isAllowed = options.isAllowed ?? ((): boolean => true);
  const byPath = new Map(folders.map((f) => [f.path, f]));
  const depthOf = (path: string): number => {
    const f = byPath.get(path);
    return f ? folderDepth(f) : 1;
  };
  const found = findSpecialCandidates(folders);
  const result: SpecialResolution = {
    mapping: {},
    details: {},
    allCandidates: { drafts: [], sent: [], trash: [], junk: [], archive: [] },
  };

  for (const role of SPECIAL_ROLES) {
    const all = found[role];
    const override = overrides[role];
    const overridePath = override !== undefined ? findOverride(folders, role, override) : undefined;
    result.allCandidates[role] = [...new Set([...(overridePath ? [overridePath] : []), ...all])];

    const capped = all.slice(0, MAX_PROBED_CANDIDATES);
    const info = async (paths: string[]): Promise<SpecialCandidateInfo[]> =>
      Promise.all(paths.map((p) => (isAllowed(p) ? probe(backend, p) : { path: p, messages: 0 })));

    if (overridePath !== undefined) {
      const shown = capped.includes(overridePath)
        ? capped
        : [overridePath, ...capped].slice(0, MAX_PROBED_CANDIDATES);
      result.mapping[role] = overridePath;
      result.details[role] = { chosen: overridePath, reason: 'override', candidates: await info(shown) };
      continue;
    }
    const first = capped[0];
    if (first === undefined) continue;

    const flagged = capped.filter((p) => {
      const f = byPath.get(p);
      return f !== undefined && specialUseOf(f) === role;
    });
    const allowedFlagged = flagged.find(isAllowed) ?? flagged[0];
    if (allowedFlagged !== undefined) {
      result.mapping[role] = allowedFlagged;
      result.details[role] = {
        chosen: allowedFlagged,
        reason: 'special-use',
        candidates: await info(capped),
      };
      continue;
    }
    if (capped.length === 1) {
      result.mapping[role] = first;
      result.details[role] = { chosen: first, reason: 'only-candidate', candidates: await info(capped) };
      continue;
    }

    const candidates = await info(capped);
    const allowed = candidates.filter((c) => isAllowed(c.path));
    let chosen: string;
    let reason: SpecialReason;
    if (allowed.length === 0) {
      chosen = first;
      reason = 'name';
    } else if (allowed.length === 1 && allowed[0]) {
      chosen = allowed[0].path;
      reason = 'only-candidate';
    } else {
      ({ chosen, reason } = pickAmong(allowed, depthOf));
    }
    result.mapping[role] = chosen;
    result.details[role] = { chosen, reason, candidates };
  }
  return result;
}
