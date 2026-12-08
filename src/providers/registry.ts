import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { MpwError } from '../errors.js';
import type { Endpoint } from '../config/schema.js';

export interface ProviderRecord {
  id: string;
  name: string;
  country: string[];
  match: { domains: string[]; mxPatterns: string[] };
  imap: Endpoint | null; // null when host is per-customer (wedos) or unsupported (outlook)
  smtp: Endpoint | null;
  alternatives?: { imap?: Partial<Endpoint>[]; smtp?: Partial<Endpoint>[] };
  requirements: {
    imapMustBeEnabled: boolean | 'unknown';
    appPassword: boolean | 'unknown';
    oauth?: boolean | 'unknown';
  };
  supported: boolean;
  notes: { en: string; cs: string };
  verified: 'yes' | 'partial' | 'no';
  source: string[];
  verifiedAt?: string;
}

const security = z.enum(['tls', 'starttls']);
const port = z.number().int().min(1).max(65535);
const endpoint = z.strictObject({ host: z.string().min(1), port, security });
const partialEndpoint = z.strictObject({
  host: z.string().min(1).optional(),
  port: port.optional(),
  security: security.optional(),
});
const tristate = z.union([z.boolean(), z.literal('unknown')]);

const isRegex = (s: string): boolean => {
  try {
    new RegExp(s, 'i');
    return true;
  } catch {
    return false;
  }
};

export const providerRecordSchema = z
  .strictObject({
    id: z.string().regex(/^[a-z0-9-]+$/),
    name: z.string().min(1),
    country: z.array(z.string().regex(/^[A-Z]{2}$/)).refine((a) => new Set(a).size === a.length, {
      message: 'country entries must be unique',
    }),
    match: z.strictObject({
      domains: z.array(z.string().min(1)),
      mxPatterns: z.array(
        z.string().min(1).refine(isRegex, { message: 'mxPatterns entry is not a valid regex' }),
      ),
    }),
    imap: endpoint.nullable(),
    smtp: endpoint.nullable(),
    alternatives: z
      .strictObject({
        imap: z.array(partialEndpoint).optional(),
        smtp: z.array(partialEndpoint).optional(),
      })
      .optional(),
    requirements: z.strictObject({
      imapMustBeEnabled: tristate,
      appPassword: tristate,
      oauth: tristate.optional(),
    }),
    supported: z.boolean(),
    notes: z.strictObject({ en: z.string(), cs: z.string() }),
    verified: z.enum(['yes', 'partial', 'no']),
    source: z.array(z.url()),
    verifiedAt: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
  })
  .refine((r) => r.verified === 'no' || r.source.length > 0, {
    message: 'source must not be empty unless verified is "no"',
    path: ['source'],
  });

/** `<package root>/providers`; works from src/providers (vitest) and dist/providers (build). */
export function providersDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'providers');
}

const cache = new Map<string, ProviderRecord[]>();

function loadFile(dir: string, file: string): ProviderRecord {
  const full = path.join(dir, file);
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(full, 'utf8'));
  } catch (err) {
    throw new MpwError(
      'config',
      `Provider file ${file} cannot be read or is not valid JSON: ${(err as Error).message}`,
      {
        cause: err,
      },
    );
  }
  const parsed = providerRecordSchema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
    throw new MpwError('config', `Invalid provider record ${file}: ${issues}`);
  }
  const expectedId = file.replace(/\.json$/, '');
  if (parsed.data.id !== expectedId) {
    throw new MpwError(
      'config',
      `Provider file ${file} has id "${parsed.data.id}"; the id must equal the file name.`,
    );
  }
  return parsed.data as ProviderRecord;
}

/** Sync, cached per directory. Skips schema.json. Throws MpwError('config') on a bad file. */
export function loadRegistry(dir: string = providersDir()): ProviderRecord[] {
  const cached = cache.get(dir);
  if (cached) return cached;
  let files: string[];
  try {
    files = readdirSync(dir)
      .filter((f) => f.endsWith('.json') && f !== 'schema.json')
      .sort();
  } catch (err) {
    throw new MpwError('config', `Provider registry directory not readable: ${dir}`, { cause: err });
  }
  const records = files.map((f) => loadFile(dir, f));
  cache.set(dir, records);
  return records;
}

export function getProvider(id: string): ProviderRecord | undefined {
  return loadRegistry().find((p) => p.id === id);
}
