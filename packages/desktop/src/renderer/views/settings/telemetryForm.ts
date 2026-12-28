/**
 * The OpenTelemetry section's draft of the settings: what its fields hold,
 * which of them core's validator refuses, and how it stands against a preset.
 */
import type { TelemetryResult, TelemetrySettingsRequest } from '@ordewell/core';
import {
  defaultTelemetrySettings, TELEMETRY_SIGNALS, telemetryPresetSettings, validateTelemetrySettings,
  type TelemetryAuth, type TelemetryOwner, type TelemetryPreset, type TelemetrySaved, type TelemetrySettings, type TelemetrySignal,
} from '@ordewell/core/plan-utils';

/** A port is held as typed, so that a wrong one stays on screen with its error. */
export interface EndpointForm { port: string; auth: TelemetryAuth; headerName: string; extraHeaders: string[] }
export type SharedForm = EndpointForm & { basePath: string };
export type SignalForm = EndpointForm & { enabled: boolean; shared: boolean; path: string };
export interface TelemetryForm {
  enabled: boolean;
  shared: SharedForm;
  traces: SignalForm;
  metrics: SignalForm;
  logs: SignalForm;
  content: TelemetrySettings['content'];
}

export const SIGNAL_NAMES: Record<TelemetrySignal, string> = { traces: 'Traces', metrics: 'Metrics', logs: 'Logs' };

export function toForm(settings: TelemetrySettings): TelemetryForm {
  const endpoint = <T extends TelemetrySettings['shared' | TelemetrySignal]>(e: T) => ({ ...e, port: String(e.port), extraHeaders: [...e.extraHeaders] });
  return {
    enabled: settings.enabled,
    shared: endpoint(settings.shared),
    traces: endpoint(settings.traces),
    metrics: endpoint(settings.metrics),
    logs: endpoint(settings.logs),
    content: { ...settings.content },
  };
}

/** The draft as settings, valid or not: a port that is no number becomes 0, which core refuses. */
export function toSettings(form: TelemetryForm): TelemetrySettings {
  const endpoint = <T extends EndpointForm>(e: T) => ({ ...e, port: /^\d+$/.test(e.port) ? Number(e.port) : 0 });
  return {
    enabled: form.enabled,
    shared: endpoint(form.shared),
    traces: endpoint(form.traces),
    metrics: endpoint(form.metrics),
    logs: endpoint(form.logs),
    content: form.content,
  };
}

/** Why core refuses the whole, or undefined. */
export function refusal(settings: TelemetrySettings): string | undefined {
  try {
    validateTelemetrySettings(settings);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** Whether core refuses `change` to an otherwise default endpoint: how one field is judged alone. */
function refuses(owner: TelemetryOwner, change: object): boolean {
  const settings = defaultTelemetrySettings();
  return refusal({ ...settings, [owner]: { ...settings[owner], ...change } }) !== undefined;
}

export interface EndpointErrors { port?: string; path?: string; headerName?: string }

const NOT_A_HEADER = 'Not a header name that can be sent.';

/** Why `name` cannot join `endpoint`'s extra headers, or undefined. */
export function extraHeaderError(owner: TelemetryOwner, endpoint: EndpointForm, name: string): string | undefined {
  if (refuses(owner, { extraHeaders: [name] })) return NOT_A_HEADER;
  if (refuses(owner, { auth: endpoint.auth, headerName: endpoint.headerName || 'x', extraHeaders: [...endpoint.extraHeaders, name] })) {
    return 'That header is already sent.';
  }
  return undefined;
}

export function endpointErrors(owner: TelemetryOwner, endpoint: SharedForm | SignalForm): EndpointErrors {
  const errors: EndpointErrors = {};
  const [pathKey, path] = 'basePath' in endpoint ? ['basePath', endpoint.basePath] : ['path', endpoint.path];
  const port = /^\d+$/.test(endpoint.port) ? Number(endpoint.port) : 0;
  if (refuses(owner, { port })) errors.port = 'A port from 1 to 65535.';
  if (refuses(owner, { [pathKey]: path })) errors.path = 'Starts with /, with no spaces, %, or . and .. parts.';
  const { auth, headerName, extraHeaders } = endpoint;
  if (auth === 'header' && !headerName) errors.headerName = 'Enter the header name.';
  else if (auth === 'header' && refuses(owner, { auth, headerName })) errors.headerName = NOT_A_HEADER;
  else if (refuses(owner, { auth, headerName, extraHeaders })) errors.headerName = 'That header is already sent.';
  return errors;
}

/**
 * The draft with what no field shows put back as saved: a wrong value left
 * behind a switch would otherwise stop every later save with nothing to fix.
 */
export function withoutHiddenErrors(form: TelemetryForm, saved: TelemetrySettings): TelemetryForm {
  const kept = toForm(saved);
  const next = { ...form };
  for (const signal of TELEMETRY_SIGNALS) {
    const own = form[signal];
    const errors = endpointErrors(signal, own);
    const before = kept[signal];
    if (own.enabled && !own.shared) continue;
    next[signal] = {
      ...own,
      ...(errors.port && { port: before.port }),
      ...(errors.path && !own.enabled && { path: before.path }),
      ...(errors.headerName && { auth: before.auth, headerName: before.headerName, extraHeaders: before.extraHeaders }),
    };
  }
  return next;
}

/**
 * `request`, which also removes each saved header value whose name is gone from
 * the settings: a renamed or dropped header must not leave its secret behind,
 * where it would also count towards the few an endpoint can hold. A name only
 * the draft has keeps its value, since a field elsewhere can hold up its save.
 */
export function withoutUnnamedHeaders(request: TelemetrySettingsRequest, saved: TelemetrySaved = {}, draft?: TelemetryForm): TelemetrySettingsRequest {
  const secrets = { ...request.secrets };
  for (const owner of ['shared', ...TELEMETRY_SIGNALS] as const) {
    const named = [request.settings[owner], draft?.[owner]].flatMap((endpoint) => endpoint ? [endpoint.headerName, ...endpoint.extraHeaders] : []);
    const gone = Object.keys(saved[owner]?.headers ?? {}).filter((name) => !named.includes(name));
    if (gone.length === 0) continue;
    const headers = { ...Object.fromEntries(gone.map((name) => [name, null])), ...secrets[owner]?.headers };
    secrets[owner] = { ...secrets[owner], headers };
  }
  return Object.keys(secrets).length > 0 ? { ...request, secrets } : request;
}

export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  const left = Object.entries(a);
  return left.length === Object.keys(b).length && left.every(([key, value]) => sameValue(value, Reflect.get(b, key)));
}

const endpointsOf = ({ shared, traces, metrics, logs }: TelemetrySettings) => ({ shared, traces, metrics, logs });

/** Whether every endpoint stands as `preset` fills it in. */
export function matchesPreset(preset: TelemetryPreset, settings: TelemetrySettings): boolean {
  return sameValue(endpointsOf(telemetryPresetSettings(preset, settings)), endpointsOf(settings));
}

/** Whether there are endpoints that neither a default nor a preset put there, which a preset would lose. */
export function hasTypedEndpoints(settings: TelemetrySettings, presets: readonly TelemetryPreset[]): boolean {
  return !sameValue(endpointsOf(settings), endpointsOf(defaultTelemetrySettings()))
    && !presets.some((preset) => matchesPreset(preset, settings));
}

/** What a preset needs to authenticate, from the endpoints it fills in. */
export function presetAuthWords(preset: TelemetryPreset): string {
  const receivers = new Set(preset.signals.map((signal) => preset.endpoints?.[signal] ?? preset.shared));
  const words = new Set<string>();
  const headers = new Set<string>();
  for (const receiver of receivers) {
    if (receiver?.auth === 'bearer') words.add('bearer token');
    if (receiver?.auth === 'basic') words.add('basic (user and password)');
    if (receiver?.auth === 'header') words.add(`custom header ${receiver.headerName ?? ''}`.trim());
    for (const name of receiver?.extraHeaders ?? []) headers.add(name);
  }
  if (headers.size > 0) words.add(`header${headers.size > 1 ? 's' : ''} ${[...headers].join(', ')}`);
  return words.size > 0 ? [...words].join(', ') : 'none';
}

/** One request's outcome in the user's words. Accepted says nothing about what the receiver then did with it. */
export function resultWords(result: TelemetryResult): string {
  const http = result.status === undefined ? '' : ` (HTTP ${result.status})`;
  const accepted = result.status !== undefined && result.status >= 200 && result.status < 300;
  switch (result.error) {
    case undefined: return accepted ? 'Accepted' : `Rejected${http}`;
    case 'partial': return accepted ? 'Accepted, but part was rejected' : `Rejected${http}`;
    case 'response': return accepted ? `Rejected${http}: the answer was not OTLP` : `Rejected${http}`;
    case 'network': return 'Unreachable';
    case 'timeout': return 'Unreachable: it did not answer in time';
    case 'credentials': return 'Not sent: a value it needs is not saved';
    case 'encoding': return 'Not sent: it could not be encoded';
    case 'cancelled': return 'Not sent: cancelled';
    case 'overflow': return 'Not sent: the queue was full';
  }
}
