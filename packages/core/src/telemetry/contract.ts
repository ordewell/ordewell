import { z } from 'zod';

export const TELEMETRY_SIGNALS = ['traces', 'metrics', 'logs'] as const;
export type TelemetrySignal = typeof TELEMETRY_SIGNALS[number];
export type TelemetryOwner = 'shared' | TelemetrySignal;

const path = z.string().max(1024).refine(value =>
  !value || (/^\/[A-Za-z0-9._~!$&'()*+,=:@/;-]*$/.test(value) &&
    !value.includes('//') && !value.split('/').some(part => part === '.' || part === '..')));
const forbidden = /^(?:(?:content|transfer|proxy|sec|x-forwarded|access-control)-|(?:host|connection|cookie2?|set-cookie|keep-alive|te|trailer|upgrade|expect|forwarded|via|origin|referer|accept-encoding|x-http-method-override|__proto__|constructor|prototype)$)/i;
const header = z.string().max(128).regex(/^[!#$%&'*+.^_`|~0-9a-z-]+$/i).refine(name => !forbidden.test(name));
export const MAX_TELEMETRY_HEADERS = 4;
const endpoint = {
  port: z.number().int().min(1).max(65535),
  auth: z.enum(['none', 'bearer', 'basic', 'header']),
  headerName: z.union([z.literal(''), header]),
  extraHeaders: z.array(header).max(MAX_TELEMETRY_HEADERS),
};
function distinct(e: { auth: string; headerName: string; extraHeaders: string[] }) {
  if (e.auth === 'header' && !e.headerName) return false;
  const names = new Set(['authorization', e.headerName.toLowerCase()]);
  const size = names.size;
  for (const name of e.extraHeaders) names.add(name.toLowerCase());
  return names.size === size + e.extraHeaders.length;
}
const signal = z.strictObject({
  ...endpoint, enabled: z.boolean(), shared: z.boolean(),
  // Empty derives /v1/<signal>. An explicit path overrides even the shared base path.
  path,
}).refine(distinct);
const settings = z.strictObject({
  enabled: z.boolean(),
  shared: z.strictObject({ ...endpoint, basePath: path }).refine(distinct),
  traces: signal, metrics: signal, logs: signal,
  content: z.strictObject({
    prompts: z.boolean(), replies: z.boolean(), thinking: z.boolean(),
    toolArguments: z.boolean(), toolOutput: z.boolean(), filePaths: z.boolean(),
  }),
});
export type TelemetrySettings = z.infer<typeof settings>;
export type TelemetryAuth = TelemetrySettings['shared']['auth'];

export function defaultTelemetrySettings(): TelemetrySettings {
  const base = () => ({ port: 4318, auth: 'none' as const, headerName: '', extraHeaders: [] });
  const off = () => ({ ...base(), enabled: false, shared: true, path: '' });
  return {
    enabled: false, shared: { ...base(), basePath: '' },
    traces: off(), metrics: off(), logs: off(),
    content: { prompts: false, replies: false, thinking: false, toolArguments: false, toolOutput: false, filePaths: false },
  };
}

export function validateTelemetrySettings(input: unknown): TelemetrySettings {
  const parsed = settings.safeParse(input);
  if (!parsed.success) throw new Error('Invalid telemetry settings');
  return parsed.data;
}

export function telemetryEndpoint(config: TelemetrySettings, key: TelemetrySignal) {
  const local = config[key];
  const owner: TelemetryOwner = local.shared ? 'shared' : key;
  const base = local.shared ? config.shared.basePath.replace(/\/$/, '') : '';
  return { owner, port: config[owner].port, path: local.path || base + '/v1/' + key };
}

type SecretFields<T> = Partial<Record<TelemetryOwner, {
  token?: T;
  user?: T;
  password?: T;
  /** Keyed by the exact configured name so editing a header never moves its value. */
  headers?: Record<string, T>;
}>>;
export type TelemetrySecrets = SecretFields<string>;
/** Absent keeps a value, null removes it. */
export type TelemetrySecretPatch = SecretFields<string | null>;
export type TelemetrySaved = SecretFields<boolean>;

const value = z.string().min(1).max(4096).regex(/^[ -~]+$/);
const user = value.refine(s => !s.includes(':'));
function secretSchema(patch: boolean) {
  const field = (v: typeof value) => patch ? v.nullable() : v;
  const fields = z.strictObject({
    token: field(value), user: field(user), password: field(value),
    headers: z.record(header, field(value)).refine(h => Object.keys(h).length <= (patch ? 2 : 1) * (MAX_TELEMETRY_HEADERS + 1)),
  }).partial();
  return z.strictObject({ shared: fields, traces: fields, metrics: fields, logs: fields }).partial();
}
const secrets = secretSchema(false);
const changes = secretSchema(true);

export function validateTelemetrySecretPatch(input: unknown): TelemetrySecretPatch {
  const parsed = changes.safeParse(input);
  if (!parsed.success) throw new Error('Invalid telemetry secrets');
  return parsed.data;
}
export function validateTelemetrySecrets(input: unknown): TelemetrySecrets {
  const parsed = secrets.safeParse(input);
  if (!parsed.success) throw new Error('Invalid telemetry secrets');
  return parsed.data as TelemetrySecrets;
}

export type TelemetryErrorKind = 'credentials' | 'network' | 'timeout' | 'response' | 'partial' | 'encoding' | 'cancelled' | 'overflow';
export type TelemetryResult = { status: number; error?: 'partial' | 'response' } | { error: TelemetryErrorKind; status?: never };
export type TelemetryStatus = Record<TelemetrySignal, {
  lastSuccess?: number;
  lastError?: TelemetryResult & { at: number };
  dropped: number;
}>;
