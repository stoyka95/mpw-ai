import type { FolderInfo } from './types.js';

export type SpecialRole = 'drafts' | 'sent' | 'trash' | 'junk' | 'archive';

export const SPECIAL_ROLES: readonly SpecialRole[] = ['drafts', 'sent', 'trash', 'junk', 'archive'];

const SPECIAL_USE_FLAG: Record<SpecialRole, string> = {
  drafts: '\\drafts',
  sent: '\\sent',
  trash: '\\trash',
  junk: '\\junk',
  archive: '\\archive',
};

/** Localised folder names (Plan §8), compared case- and diacritics-insensitively. */
const NAME_FALLBACK: Record<SpecialRole, readonly string[]> = {
  drafts: ['Drafts', 'Koncepty', 'Rozepsané'],
  sent: ['Sent', 'Sent Items', 'Sent Messages', 'Odeslané', 'Odeslaná pošta', 'Odeslané položky'],
  trash: ['Trash', 'Bin', 'Deleted', 'Deleted Items', 'Deleted Messages', 'Koš', 'Odstraněné'],
  junk: ['Junk', 'Junk E-mail', 'Junk Email', 'Spam', 'Nevyžádaná pošta'],
  archive: ['Archive', 'Archiv'],
};

/** NFD + strip combining marks + lower case + collapsed whitespace. */
export function normalizeFolderName(name: string): string {
  return name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

const NAME_LOOKUP: Record<SpecialRole, ReadonlySet<string>> = {
  drafts: new Set(NAME_FALLBACK.drafts.map(normalizeFolderName)),
  sent: new Set(NAME_FALLBACK.sent.map(normalizeFolderName)),
  trash: new Set(NAME_FALLBACK.trash.map(normalizeFolderName)),
  junk: new Set(NAME_FALLBACK.junk.map(normalizeFolderName)),
  archive: new Set(NAME_FALLBACK.archive.map(normalizeFolderName)),
};

function segments(folder: FolderInfo): string[] {
  const parts = folder.delimiter ? folder.path.split(folder.delimiter) : [folder.path];
  return parts.filter((p) => p.length > 0);
}

export function folderDepth(folder: FolderInfo): number {
  return segments(folder).length;
}

function lastSegment(folder: FolderInfo): string {
  const parts = segments(folder);
  return parts[parts.length - 1] ?? folder.path;
}

export function isSelectableFolder(folder: FolderInfo): boolean {
  return !folder.flags.some((f) => {
    const l = f.toLowerCase();
    return l === '\\noselect' || l === '\\nonexistent';
  });
}

export function specialUseOf(folder: FolderInfo): SpecialRole | undefined {
  const marks = [folder.specialUse, ...folder.flags]
    .filter((m): m is string => typeof m === 'string')
    .map((m) => m.toLowerCase());
  return SPECIAL_ROLES.find((role) => marks.includes(SPECIAL_USE_FLAG[role]));
}

/** Shallower path wins; equal depth keeps the earlier folder in the server's listing order. */
function pickShallowest(candidates: FolderInfo[]): FolderInfo | undefined {
  let best: FolderInfo | undefined;
  for (const c of candidates) {
    if (best === undefined || folderDepth(c) < folderDepth(best)) best = c;
  }
  return best;
}

/**
 * Maps well-known roles to the REAL folder paths of the server.
 * 1) SPECIAL-USE attributes (\Drafts \Sent \Trash \Junk \Archive);
 * 2) name fallback on the LAST path segment (so `INBOX.Koncepty` and `INBOX/Odeslané` match),
 *    case- and diacritics-insensitive. A folder that already carries a SPECIAL-USE role is never
 *    reused for another role by name.
 */
export function mapSpecialFolders(folders: FolderInfo[]): Partial<Record<SpecialRole, string>> {
  const result: Partial<Record<SpecialRole, string>> = {};
  const usable = folders.filter(isSelectableFolder);
  const roleOf = new Map<FolderInfo, SpecialRole | undefined>(usable.map((f) => [f, specialUseOf(f)]));

  for (const role of SPECIAL_ROLES) {
    const best = pickShallowest(usable.filter((f) => roleOf.get(f) === role));
    if (best) result[role] = best.path;
  }

  for (const role of SPECIAL_ROLES) {
    if (result[role] !== undefined) continue;
    const names = NAME_LOOKUP[role];
    const candidates = usable.filter((f) => {
      const claimed = roleOf.get(f);
      if (claimed !== undefined && claimed !== role) return false;
      if (f.path.toUpperCase() === 'INBOX') return false;
      return names.has(normalizeFolderName(lastSegment(f)));
    });
    const best = pickShallowest(candidates);
    if (best) result[role] = best.path;
  }
  return result;
}

/**
 * ALL plausible folders per role, best first: folders flagged SPECIAL-USE for the role (shallowest first), then
 * folders whose last path segment is a known name for the role (shallowest first, listing order inside a depth).
 * `\Noselect`/`\Nonexistent` folders, INBOX and folders that carry a SPECIAL-USE flag of ANOTHER role are left out.
 * Several candidates mean the mailbox has duplicates (e.g. `Sent` and `Odeslane`); see `resolveSpecialFolders`
 * (special-resolve.ts) for how the active one is chosen.
 */
export function findSpecialCandidates(folders: FolderInfo[]): Record<SpecialRole, string[]> {
  const usable = folders.filter(isSelectableFolder);
  const roleOf = new Map<FolderInfo, SpecialRole | undefined>(usable.map((f) => [f, specialUseOf(f)]));
  // Array.prototype.sort is stable: equal depths keep the server's listing order.
  const byDepth = (a: FolderInfo, b: FolderInfo): number => folderDepth(a) - folderDepth(b);
  const out: Record<SpecialRole, string[]> = { drafts: [], sent: [], trash: [], junk: [], archive: [] };
  for (const role of SPECIAL_ROLES) {
    const flagged = usable.filter((f) => roleOf.get(f) === role).sort(byDepth);
    const named = usable
      .filter((f) => {
        const claimed = roleOf.get(f);
        if (claimed !== undefined) return false;
        if (f.path.toUpperCase() === 'INBOX') return false;
        return NAME_LOOKUP[role].has(normalizeFolderName(lastSegment(f)));
      })
      .sort(byDepth);
    out[role] = [...new Set([...flagged, ...named].map((f) => f.path))];
  }
  return out;
}

/**
 * Role implied by the NAME alone (last path segment, case- and diacritics-insensitive), e.g. `Koš` or
 * `INBOX.Spam`. Used to recognise trash-like folders that carry no SPECIAL-USE attribute. `INBOX` itself has
 * no role.
 */
export function specialRoleByName(path: string, delimiter?: string | null): SpecialRole | undefined {
  if (path.toUpperCase() === 'INBOX') return undefined;
  const parts = (delimiter ? path.split(delimiter) : [path]).filter((p) => p.length > 0);
  const last = normalizeFolderName(parts[parts.length - 1] ?? path);
  return SPECIAL_ROLES.find((role) => NAME_LOOKUP[role].has(last));
}
