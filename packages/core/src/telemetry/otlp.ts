export interface OtlpEndpoint { port: number; path: string }
export interface TraceSettings extends OtlpEndpoint { enabled: boolean }
export const TRACE_DEFAULTS: TraceSettings = { enabled: false, port: 4318, path: '/v1/traces' };
export const TRACE_LABEL = 'Send run traces to a local receiver';

export function traceSettings(enabled: boolean, rawPort?: unknown, rawPath?: unknown): TraceSettings | string {
  const port = rawPort === undefined || rawPort === '' ? TRACE_DEFAULTS.port : rawPort;
  const path = rawPath === undefined || rawPath === '' ? TRACE_DEFAULTS.path : rawPath;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return 'Use a whole port number from 1 to 65535.';
  if (typeof path !== 'string' || !/^\/(?!\/)/.test(path) || /[\s\p{Cc}\p{Cs}?#\\]/u.test(path))
    return 'Start the path with a single slash and omit whitespace, control characters, ?, # and backslashes.';
  return { enabled, port, path };
}

export function traceEnv({ enabled, port, path }: Partial<TraceSettings>): Record<string, string> {
  const env: Record<string, string> = {};
  if (enabled !== undefined) env.ORDEWELL_TRACES = String(enabled);
  if (port !== undefined) env.ORDEWELL_TRACES_PORT = String(port);
  if (path !== undefined) env.ORDEWELL_TRACES_PATH = path;
  return env;
}
