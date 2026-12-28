export interface OtlpEndpoint { port: number; path: string }
export interface OtlpTarget { id: string; name: string; traces: OtlpEndpoint }
export const OTLP_TARGETS: readonly OtlpTarget[] = [
  { id: 'otlp', name: 'Standard OTLP/HTTP', traces: { port: 4318, path: '/v1/traces' } },
];

/** Undefined means off. A string explains why the setting was refused. */
export function parseOtlp(raw: string): OtlpEndpoint | string | undefined {
  if (!raw) return undefined;
  const target = OTLP_TARGETS.find(t => t.id === raw);
  if (target) return target.traces;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return 'Choose a known OTLP target or enter a JSON object.'; }
  const reason = 'Only traces with port and path are allowed.';
  if (!value || typeof value !== 'object' || !('traces' in value) || Object.keys(value).length !== 1) return reason;
  const traces = value.traces;
  if (!traces || typeof traces !== 'object' || Array.isArray(traces) ||
      Object.keys(traces).some(k => k !== 'port' && k !== 'path')) return reason;
  const port = 'port' in traces ? traces.port : OTLP_TARGETS[0].traces.port;
  const path = 'path' in traces ? traces.path : OTLP_TARGETS[0].traces.path;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return 'Use a whole port number from 1 to 65535.';
  if (typeof path !== 'string' || !/^\/(?!\/)/.test(path) || /[\s\p{Cc}\p{Cs}?#\\]/u.test(path))
    return 'Start the path with a single slash and omit whitespace, control characters, ?, # and backslashes.';
  return { port, path };
}

export function serializeOtlp(traces?: OtlpEndpoint): string {
  if (!traces) return '';
  return OTLP_TARGETS.find(t => t.traces.port === traces.port && t.traces.path === traces.path)?.id ?? JSON.stringify({ traces });
}
