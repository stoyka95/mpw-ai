import { z } from 'zod';

export const PERMISSIONS = ['read', 'draft', 'organize', 'trash', 'send'] as const;
export type Permission = (typeof PERMISSIONS)[number];
export type Security = 'tls' | 'starttls';
export interface Endpoint {
  host: string;
  port: number;
  security: Security;
}

/** Exactly one of the two fields is set. */
export interface AuthConfig {
  passwordEnv?: string;
  passwordCommand?: string | string[];
}

/** Explicit special-folder paths; they win over auto-detection (must exist on the server). */
export interface SpecialFoldersConfig {
  drafts?: string;
  sent?: string;
  trash?: string;
  junk?: string;
  archive?: string;
}

export interface AccountConfig {
  email: string;
  username?: string; // default = email
  provider?: string; // registry id
  imap?: Partial<Endpoint>; // manual override
  smtp?: Partial<Endpoint>;
  auth: AuthConfig;
  permissions: Permission[]; // default ['read']; 'read' is always implied
  folders: { allow: string[]; deny: string[]; special?: SpecialFoldersConfig };
  insecureTls: boolean; // default false
  allowedRecipientDomains?: string[];
  /**
   * authserv-ids (host names) of the receiving mail system whose Authentication-Results headers are believed,
   * in addition to the registrable domain of the IMAP host. Subdomains match.
   */
  trustedAuthservIds?: string[];
}

export interface Limits {
  searchMax: number;
  bodyMaxChars: number;
  sendPerHour: number;
  maxRecipients: number;
  toolCallsPerMinute: number;
}

export interface AppConfig {
  accounts: Record<string, AccountConfig>;
  limits: Limits;
  source: 'file' | 'env';
  path?: string;
}

export const DEFAULT_LIMITS: Limits = {
  searchMax: 50,
  bodyMaxChars: 20000,
  sendPerHour: 10,
  maxRecipients: 5,
  toolCallsPerMinute: 60,
};

export const PLAIN_PASSWORD_MESSAGE =
  'Plain-text passwords are not supported in config files. Use auth.passwordEnv or auth.passwordCommand.';

const PASSWORD_KEY = /^password$/i;

/** Walks plain objects/arrays and reports the path of every `password` key. */
function findPasswordKeys(
  value: unknown,
  path: (string | number)[] = [],
  out: (string | number)[][] = [],
): (string | number)[][] {
  if (Array.isArray(value)) {
    value.forEach((v, i) => findPasswordKeys(v, [...path, i], out));
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (PASSWORD_KEY.test(k)) out.push([...path, k]);
      else findPasswordKeys(v, [...path, k], out);
    }
  }
  return out;
}

const hostSchema = z.string().trim().min(1, 'host must not be empty');
const portSchema = z.number().int().min(1).max(65535);
const securitySchema = z.enum(['tls', 'starttls']);

const partialEndpointSchema = z.strictObject({
  host: hostSchema.optional(),
  port: portSchema.optional(),
  security: securitySchema.optional(),
});

const authSchema = z
  .strictObject({
    passwordEnv: z.string().trim().min(1).optional(),
    passwordCommand: z.union([z.string().trim().min(1), z.array(z.string().min(1)).min(1)]).optional(),
  })
  .refine((a) => (a.passwordEnv === undefined) !== (a.passwordCommand === undefined), {
    message: 'Set exactly one of auth.passwordEnv or auth.passwordCommand.',
  });

const permissionsSchema = z
  .array(z.enum(PERMISSIONS))
  .default(['read'])
  .transform((list): Permission[] => {
    // 'read' is always implied; keep canonical order and drop duplicates.
    const set = new Set<Permission>(list);
    set.add('read');
    return PERMISSIONS.filter((p) => set.has(p));
  });

const specialFolderPath = z.string().trim().min(1).max(500);

const specialFoldersSchema = z.strictObject({
  drafts: specialFolderPath.optional(),
  sent: specialFolderPath.optional(),
  trash: specialFolderPath.optional(),
  junk: specialFolderPath.optional(),
  archive: specialFolderPath.optional(),
});

const foldersSchema = z
  .strictObject({
    allow: z.array(z.string().min(1)).default(['*']),
    deny: z.array(z.string().min(1)).default([]),
    special: specialFoldersSchema.optional(),
  })
  .prefault({});

const accountFieldsSchema = z.strictObject({
  email: z.email(),
  username: z.string().min(1).optional(),
  provider: z.string().min(1).optional(),
  imap: partialEndpointSchema.optional(),
  smtp: partialEndpointSchema.optional(),
  auth: authSchema,
  permissions: permissionsSchema,
  folders: foldersSchema,
  insecureTls: z.boolean().default(false),
  allowedRecipientDomains: z
    .array(
      z
        .string()
        .min(1)
        .transform((d) => d.toLowerCase()),
    )
    .optional(),
  trustedAuthservIds: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(100)
        .regex(/^[A-Za-z0-9.-]+$/, 'must be a host name (letters, digits, dots and hyphens)')
        .transform((d) => d.toLowerCase()),
    )
    .max(20)
    .optional(),
});

export const INSECURE_TLS_MESSAGE =
  'insecureTls: true requires imap.host (and smtp.host when permissions include "send") to be set explicitly: ' +
  'server auto-detection must never run with certificate validation turned off.';

/**
 * `insecureTls` disables certificate validation. Combined with auto-detection (DNS/autoconfig/probing) that
 * would hand the password to whatever host a forged DNS answer names, so every endpoint in use must be pinned.
 */
const accountObjectSchema = accountFieldsSchema.superRefine((acc, ctx) => {
  if (!acc.insecureTls) return;
  const sends = acc.permissions.includes('send');
  if (!acc.imap?.host || (sends && !acc.smtp?.host)) {
    ctx.addIssue({ code: 'custom', message: INSECURE_TLS_MESSAGE, path: ['insecureTls'] });
  }
});

/** Rejects any `password` key anywhere in an account before the structural validation runs. */
const accountSchema = z
  .unknown()
  .superRefine((val, ctx) => {
    for (const path of findPasswordKeys(val)) {
      ctx.addIssue({ code: 'custom', message: PLAIN_PASSWORD_MESSAGE, path });
    }
  })
  .pipe(accountObjectSchema);

const positiveInt = (def: number): z.ZodDefault<z.ZodNumber> => z.number().int().positive().default(def);

const limitsSchema = z
  .strictObject({
    searchMax: positiveInt(DEFAULT_LIMITS.searchMax),
    bodyMaxChars: positiveInt(DEFAULT_LIMITS.bodyMaxChars),
    sendPerHour: positiveInt(DEFAULT_LIMITS.sendPerHour),
    maxRecipients: positiveInt(DEFAULT_LIMITS.maxRecipients),
    toolCallsPerMinute: positiveInt(DEFAULT_LIMITS.toolCallsPerMinute),
  })
  .prefault({});

export const configFileSchema = z.strictObject({
  $schema: z.string().optional(),
  accounts: z
    .record(z.string().min(1), accountSchema)
    .refine((a) => Object.keys(a).length > 0, { message: 'At least one account is required.' }),
  limits: limitsSchema,
});

export type ConfigFile = z.output<typeof configFileSchema>;

// Compile-time guarantee that the zod output stays assignable to the public interfaces.
type AssertAssignable<_T extends U, U> = true;
export type _ConfigMatchesInterfaces = AssertAssignable<ConfigFile['accounts'][string], AccountConfig> &
  AssertAssignable<ConfigFile['limits'], Limits>;
