import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MpwError } from '../../src/errors.js';
import {
  getProvider,
  loadRegistry,
  providerRecordSchema,
  providersDir,
} from '../../src/providers/registry.js';

// --- a tiny JSON Schema (draft 2020-12 subset) validator: enough for providers/schema.json, no ajv ---
type Json = unknown;
type Schema = Record<string, Json>;

function validate(schema: Schema, value: Json, root: Schema, at = '$'): string[] {
  const errors: string[] = [];
  const fail = (msg: string): number => errors.push(`${at}: ${msg}`);
  if (typeof schema['$ref'] === 'string') {
    const name = (schema['$ref'] as string).replace('#/$defs/', '');
    return validate((root['$defs'] as Record<string, Schema>)[name] as Schema, value, root, at);
  }
  if ('const' in schema && value !== schema['const']) fail(`must equal ${JSON.stringify(schema['const'])}`);
  if (Array.isArray(schema['enum']) && !schema['enum'].includes(value)) fail('not in enum');
  if (Array.isArray(schema['anyOf'])) {
    const branches = (schema['anyOf'] as Schema[]).map((s) => validate(s, value, root, at));
    if (!branches.some((e) => e.length === 0)) fail('matches no anyOf branch');
  }
  const type = schema['type'];
  const isObj = typeof value === 'object' && value !== null && !Array.isArray(value);
  const typeOk: Record<string, boolean> = {
    object: isObj,
    array: Array.isArray(value),
    string: typeof value === 'string',
    boolean: typeof value === 'boolean',
    null: value === null,
    integer: Number.isInteger(value),
  };
  if (typeof type === 'string' && !typeOk[type]) return [...errors, `${at}: expected ${type}`];
  if (typeof value === 'string') {
    if (typeof schema['minLength'] === 'number' && value.length < schema['minLength']) fail('too short');
    if (typeof schema['pattern'] === 'string' && !new RegExp(schema['pattern']).test(value)) fail('pattern');
    if (schema['format'] === 'uri' && !URL.canParse(value)) fail('not a URI');
  }
  if (typeof value === 'number') {
    if (typeof schema['minimum'] === 'number' && value < schema['minimum']) fail('below minimum');
    if (typeof schema['maximum'] === 'number' && value > schema['maximum']) fail('above maximum');
  }
  if (Array.isArray(value)) {
    if (typeof schema['minItems'] === 'number' && value.length < schema['minItems']) fail('too few items');
    if (schema['uniqueItems'] === true && new Set(value).size !== value.length) fail('items not unique');
    if (schema['items']) {
      value.forEach((v, i) => errors.push(...validate(schema['items'] as Schema, v, root, `${at}[${i}]`)));
    }
  }
  if (isObj) {
    const obj = value as Record<string, Json>;
    const props = (schema['properties'] ?? {}) as Record<string, Schema>;
    for (const key of (schema['required'] ?? []) as string[]) if (!(key in obj)) fail(`missing "${key}"`);
    for (const [k, v] of Object.entries(obj)) {
      if (props[k]) errors.push(...validate(props[k], v, root, `${at}.${k}`));
      else if (schema['additionalProperties'] === false) fail(`unexpected "${k}"`);
    }
  }
  if (schema['if'] && validate(schema['if'] as Schema, value, root, at).length === 0 && schema['then']) {
    errors.push(...validate(schema['then'] as Schema, value, root, at));
  }
  return errors;
}

const dir = providersDir();
const jsonSchema = JSON.parse(readFileSync(path.join(dir, 'schema.json'), 'utf8')) as Schema;
const files = readdirSync(dir).filter((f) => f.endsWith('.json') && f !== 'schema.json');
const raw = (f: string): Record<string, unknown> =>
  JSON.parse(readFileSync(path.join(dir, f), 'utf8')) as Record<string, unknown>;

describe('providersDir', () => {
  it('points at <package root>/providers', () => {
    expect(path.basename(dir)).toBe('providers');
    expect(files.length).toBeGreaterThanOrEqual(9);
    expect(readdirSync(dir)).toContain('schema.json');
  });
});

describe('shipped provider records', () => {
  it.each(files)('%s validates with zod AND providers/schema.json, and agrees on both', (file) => {
    const data = raw(file);
    expect(validate(jsonSchema, data, jsonSchema)).toEqual([]);
    const parsed = providerRecordSchema.safeParse(data);
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
  });

  it.each(files)('%s: id equals the file name; verified and source are consistent', (file) => {
    const r = raw(file);
    expect(r['id']).toBe(file.replace(/\.json$/, ''));
    expect(['yes', 'partial', 'no']).toContain(r['verified']);
    expect(Array.isArray(r['source'])).toBe(true);
    if (r['verified'] !== 'no') expect((r['source'] as unknown[]).length).toBeGreaterThan(0);
    for (const url of r['source'] as string[]) expect(url).toMatch(/^https?:\/\//);
  });

  it('every non-verified record asks for verification in its notes', () => {
    for (const file of files) {
      const r = raw(file);
      if (r['verified'] === 'yes') continue;
      const notes = r['notes'] as { en: string; cs: string };
      expect(notes.en, file).toContain('mpw-ai doctor');
      expect(notes.cs, file).toContain('mpw-ai doctor');
    }
  });

  it('ids are unique and the registry loads every file (schema.json skipped)', () => {
    const registry = loadRegistry();
    const ids = registry.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.sort()).toEqual(files.map((f) => f.replace(/\.json$/, '')).sort());
  });
});

describe('the two validators agree on broken records', () => {
  const base = (): Record<string, unknown> => structuredClone(raw('seznam.json'));
  const mutations: [string, (r: Record<string, unknown>) => void][] = [
    ['unknown top-level key', (r) => void (r['extra'] = 1)],
    ['missing notes.cs', (r) => void delete (r['notes'] as Record<string, unknown>)['cs']],
    ['bad security', (r) => void ((r['imap'] as Record<string, unknown>)['security'] = 'ssl')],
    ['port out of range', (r) => void ((r['imap'] as Record<string, unknown>)['port'] = 70000)],
    ['bad verified value', (r) => void (r['verified'] = 'maybe')],
    ['partial without sources', (r) => void (r['source'] = [])],
    ['verified without sources', (r) => void ((r['verified'] = 'yes'), (r['source'] = []))],
    ['bad id', (r) => void (r['id'] = 'Seznam CZ')],
    ['bad country', (r) => void (r['country'] = ['cz'])],
    ['bad verifiedAt', (r) => void (r['verifiedAt'] = '8.12.2026')],
    [
      'tristate garbage',
      (r) => void ((r['requirements'] as Record<string, unknown>)['appPassword'] = 'maybe'),
    ],
  ];
  it.each(mutations)('%s is rejected by both', (_name, mutate) => {
    const r = base();
    mutate(r);
    expect(validate(jsonSchema, r, jsonSchema).length).toBeGreaterThan(0);
    expect(providerRecordSchema.safeParse(r).success).toBe(false);
  });
  it('an unverified record without sources is fine in both', () => {
    const r = base();
    r['verified'] = 'no';
    r['source'] = [];
    expect(validate(jsonSchema, r, jsonSchema)).toEqual([]);
    expect(providerRecordSchema.safeParse(r).success).toBe(true);
  });
  it('zod additionally rejects an invalid mxPatterns regex', () => {
    const r = base();
    (r['match'] as Record<string, unknown>)['mxPatterns'] = ['('];
    expect(providerRecordSchema.safeParse(r).success).toBe(false);
  });
});

describe('getProvider', () => {
  it('finds known providers and returns undefined for others', () => {
    expect(getProvider('seznam')?.imap).toEqual({ host: 'imap.seznam.cz', port: 993, security: 'tls' });
    expect(getProvider('wedos')?.imap).toBeNull();
    expect(getProvider('outlook')?.supported).toBe(false);
    expect(getProvider('does-not-exist')).toBeUndefined();
  });
  it('loadRegistry is cached per directory', () => {
    expect(loadRegistry()).toBe(loadRegistry());
  });
});

describe('loadRegistry with a custom directory', () => {
  let tmp: string;
  beforeAll(() => {
    tmp = mkdtempSync(path.join(tmpdir(), 'mpw-registry-'));
  });
  afterAll(() => {
    rmSync(tmp, { recursive: true, force: true });
  });
  const put = (sub: string, name: string, content: unknown): string => {
    const d = path.join(tmp, sub);
    mkdirSync(d, { recursive: true });
    writeFileSync(path.join(d, name), typeof content === 'string' ? content : JSON.stringify(content));
    return d;
  };

  it('loads valid files, ignores schema.json and non-json files', () => {
    const rec = raw('seznam.json');
    put('ok', 'seznam.json', rec);
    put('ok', 'schema.json', { not: 'a record' });
    const d = put('ok', 'README.txt', 'hello');
    expect(loadRegistry(d).map((p) => p.id)).toEqual(['seznam']);
  });

  it('invalid JSON -> MpwError(config) naming the file', () => {
    const d = put('badjson', 'x.json', '{ nope');
    expect(() => loadRegistry(d)).toThrow(MpwError);
    expect(() => loadRegistry(d)).toThrow(/x\.json/);
  });

  it('schema violation -> MpwError(config) listing the field', () => {
    const rec = raw('seznam.json');
    rec['verified'] = 'maybe';
    const d = put('badschema', 'seznam.json', rec);
    expect(() => loadRegistry(d)).toThrow(/verified/);
  });

  it('id != file name -> MpwError(config)', () => {
    const d = put('badid', 'other.json', raw('seznam.json'));
    expect(() => loadRegistry(d)).toThrow(/must equal the file name/);
  });

  it('missing directory -> MpwError(config)', () => {
    expect(() => loadRegistry(path.join(tmp, 'nope'))).toThrow(MpwError);
  });
});
