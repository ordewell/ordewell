import { z } from 'zod';

export const TELEMETRY_SIGNALS = ['traces', 'metrics', 'logs'] as const;
export type TelemetrySignal = typeof TELEMETRY_SIGNALS[number];
/** Whose port, authentication and headers an endpoint uses. */
export type TelemetryOwner = 'shared' | TelemetrySignal;

export const TELEMETRY_CONTENT = ['prompts', 'replies', 'thinking', 'toolArguments', 'toolOutput', 'filePaths'] as const;
/** What text may be exported: each kind has its own switch, all off by default. */
export type TelemetryContent = typeof TELEMETRY_CONTENT[number];

// No percent-encoding: an encoded slash, dot segment or control character would pass a check of the text alone.
const path = z.string().max(1024).refine(value =>
  !value || (/^\/[A-Za-z0-9._~!$&'()*+,=:@/;-]*$/.test(value) &&
    !value.includes('//') && !value.split('/').some(part => part === '.' || part === '..')));
// What frames the request, routes it or carries another party's credentials, and names an object cannot hold safely.
const forbidden = /^(?:(?:content|transfer|proxy|sec|x-forwarded|access-control)-|(?:host|connection|cookie2?|set-cookie|keep-alive|te|trailer|upgrade|expect|forwarded|via|origin|referer|accept-encoding|x-http-method-override|__proto__|constructor|prototype)$)/i;
const header = z.string().max(128).regex(/^[!#$%&'*+.^_`|~0-9a-z-]+$/i).refine(name => !forbidden.test(name));
export const MAX_TELEMETRY_HEADERS = 4;
const endpoint = {
  port: z.number().int().min(1).max(65535),
  auth: z.enum(['none', 'bearer', 'basic', 'header']),
  /** The header that carries the secret when `auth` is `header`; its value is saved under this name. */
  headerName: z.union([z.literal(''), header]),
  /** Further headers the receiver needs, by name only: every value is a secret. */
  extraHeaders: z.array(header).max(MAX_TELEMETRY_HEADERS),
};
function distinct(e: { auth: string; headerName: string; extraHeaders: string[] }) {
  if (e.auth === 'header' && !e.headerName) return false;
  const taken = new Set(['authorization', e.headerName.toLowerCase()]);
  return e.extraHeaders.every(name => !taken.has(name.toLowerCase()) && taken.add(name.toLowerCase()));
}
const signal = z.strictObject({
  ...endpoint, enabled: z.boolean(),
  /** Uses the shared port, authentication and headers; its own are then ignored. */
  shared: z.boolean(),
  /** Empty derives `/v1/<signal>`. A path given here replaces the whole path, on the shared port too. */
  path,
}).refine(distinct);
const switches = Object.fromEntries(TELEMETRY_CONTENT.map(key => [key, z.boolean()])) as Record<TelemetryContent, z.ZodBoolean>;
const settings = z.strictObject({
  enabled: z.boolean(),
  /** `/v1/<signal>` is added to `basePath`. */
  shared: z.strictObject({ ...endpoint, basePath: path }).refine(distinct),
  traces: signal, metrics: signal, logs: signal,
  content: z.strictObject(switches),
});
/** Everything readable. It names the headers in use, and never holds a value of one. */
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

/** What a client sent is wrong, as opposed to a fault in saving it. */
export class TelemetryInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TelemetryInputError';
  }
}

/** Names the field at fault, never its value: a secret can be pasted into the wrong one. */
function invalid(what: string, error: z.ZodError): TelemetryInputError {
  const field = error.issues[0]?.path.slice(0, 2).join('.');
  return new TelemetryInputError(`Invalid telemetry ${what}${field ? `: ${field}` : ''}`);
}

export function validateTelemetrySettings(input: unknown): TelemetrySettings {
  const parsed = settings.safeParse(input);
  if (!parsed.success) throw invalid('settings', parsed.error);
  return parsed.data;
}

/** Where a signal goes on 127.0.0.1, and whose authentication and headers go with it. */
export function telemetryEndpoint(config: TelemetrySettings, key: TelemetrySignal): { owner: TelemetryOwner; port: number; path: string } {
  const local = config[key];
  const owner: TelemetryOwner = local.shared ? 'shared' : key;
  const base = local.shared ? config.shared.basePath.replace(/\/$/, '') : '';
  return { owner, port: config[owner].port, path: local.path || base + '/v1/' + key };
}

interface SecretFields<T> {
  token?: T;
  user?: T;
  password?: T;
  /** By the exact name in `headerName` or `extraHeaders`, so renaming a header never moves its value to another. */
  headers?: Record<string, T>;
}
/** The values themselves, by the endpoint they belong to. Only a host's private storage and the module hold them. */
export type TelemetrySecrets = Partial<Record<TelemetryOwner, SecretFields<string>>>;
/** A write: an absent field keeps its value, null removes it. */
export type TelemetrySecretPatch = Partial<Record<TelemetryOwner, SecretFields<string | null>>>;
/** A read: only whether each value is saved. */
export type TelemetrySaved = Partial<Record<TelemetryOwner, SecretFields<boolean>>>;

const value = z.string().min(1).max(4096).regex(/^[ -~]+$/);
// Sent in base64, so any text will do but a control character; a user ends at the first colon.
const phrase = z.string().min(1).max(4096).regex(/^[^\p{Cc}]+$/u);
function secretSchema(patch: boolean) {
  const field = (v: z.ZodString) => patch ? v.nullable() : v;
  const fields = z.strictObject({
    token: field(value), user: field(phrase.regex(/^[^:]+$/)), password: field(phrase),
    // A patch can remove every header and set as many.
    headers: z.record(header, field(value)).refine(h => Object.keys(h).length <= (patch ? 2 : 1) * (MAX_TELEMETRY_HEADERS + 1)),
  }).partial();
  return z.strictObject({ shared: fields, traces: fields, metrics: fields, logs: fields }).partial();
}
const secrets = secretSchema(false);
const changes = secretSchema(true);

export function validateTelemetrySecretPatch(input: unknown): TelemetrySecretPatch {
  const parsed = changes.safeParse(input);
  if (!parsed.success) throw invalid('secrets', parsed.error);
  return parsed.data;
}
export function validateTelemetrySecrets(input: unknown): TelemetrySecrets {
  const parsed = secrets.safeParse(input);
  if (!parsed.success) throw invalid('secrets', parsed.error);
  return parsed.data as TelemetrySecrets;
}

const OWNERS: readonly TelemetryOwner[] = ['shared', ...TELEMETRY_SIGNALS];

/** The secrets after a write: what the patch leaves out stays. */
export function applyTelemetrySecretPatch(saved: TelemetrySecrets, patch: TelemetrySecretPatch): TelemetrySecrets {
  const kept = <T extends object>(fields: T) => Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== null));
  const next: TelemetrySecrets = {};
  for (const owner of OWNERS) {
    const headers = kept({ ...saved[owner]?.headers, ...patch[owner]?.headers });
    const fields = { ...kept({ ...saved[owner], ...patch[owner], headers: null }), ...(Object.keys(headers).length && { headers }) };
    if (Object.keys(fields).length) next[owner] = fields;
  }
  return next;
}

/** What a read may say of the secrets. */
export function savedTelemetrySecrets(saved: TelemetrySecrets): TelemetrySaved {
  const flags: TelemetrySaved = {};
  for (const owner of OWNERS) {
    const fields = saved[owner];
    if (!fields) continue;
    const { headers, ...rest } = fields;
    const set = (from: object) => Object.fromEntries(Object.keys(from).map(name => [name, true]));
    flags[owner] = { ...set(rest), ...(headers && { headers: set(headers) }) };
  }
  return flags;
}

/**
 * Why nothing, or not all of it, arrived. Never a word of what the receiver answered.
 * `credentials`: a value the endpoint needs is not saved, so nothing was sent.
 * `partial`: accepted, less what the receiver rejected. `response`: an answer that is not OTLP's.
 */
export type TelemetryErrorKind = 'credentials' | 'network' | 'timeout' | 'response' | 'partial' | 'encoding' | 'cancelled' | 'overflow';
/** One request's outcome: it succeeded when `status` is 2xx and there is no `error`. */
export type TelemetryResult = { status: number; error?: 'partial' | 'response' } | { error: TelemetryErrorKind; status?: never };
export interface TelemetrySignalStatus {
  /** Epoch milliseconds. */
  lastSuccess?: number;
  lastError?: TelemetryResult & { at: number };
  /** Spans, log records or measurements lost since the signal's endpoint was last configured. */
  dropped: number;
}
export type TelemetryStatus = Record<TelemetrySignal, TelemetrySignalStatus>;
/** One result for each signal that is on; a signal that is off is not tried. */
export type TelemetryTestResults = Partial<Record<TelemetrySignal, TelemetryResult>>;
