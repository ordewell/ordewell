import { defaultTelemetrySettings, TELEMETRY_SIGNALS, type TelemetryAuth, type TelemetrySettings, type TelemetrySignal } from './contract';

interface Receiver {
  port: number;
  auth?: TelemetryAuth;
  headerName?: string;
  extraHeaders?: readonly string[];
}

/**
 * One local receiver. To add one, add an entry: no other code or UI knows a
 * preset by name. It fills in fields a user can still change, and names the
 * credentials the receiver needs, never their values.
 */
export interface TelemetryPreset {
  id: string;
  name: string;
  /** What the receiver accepts, and so what the preset turns on. */
  signals: readonly TelemetrySignal[];
  /** One endpoint for every signal without its own; `/v1/<signal>` is added to `basePath`. */
  shared?: Receiver & { basePath?: string };
  /** A signal's own endpoint, with its full path. */
  endpoints?: Partial<Record<TelemetrySignal, Receiver & { path: string }>>;
  /** What the receiver needs turned on, or where to find a value it asks for. */
  note: string;
  /** The official pages the values were taken from. */
  docs: readonly string[];
}

const standard = { port: 4318 };
const victoria = {
  metrics: { port: 8428, path: '/opentelemetry/v1/metrics' },
  logs: { port: 9428, path: '/insert/opentelemetry/v1/logs' },
};
const victoriaDocs = [
  'https://docs.victoriametrics.com/victoriametrics/url-examples/',
  'https://docs.victoriametrics.com/victorialogs/data-ingestion/opentelemetry/',
];
const grafana = {
  traces: { port: 4318, path: '/v1/traces' },
  logs: { port: 3100, path: '/otlp/v1/logs' },
};
const grafanaDocs = [
  'https://grafana.com/docs/tempo/latest/configuration/',
  'https://grafana.com/docs/loki/latest/send-data/otel/',
];
const parseable = (signal: TelemetrySignal) => ({ port: 8000, path: '/v1/' + signal, auth: 'bearer' as const, extraHeaders: ['X-P-Stream'] });

export const TELEMETRY_PRESETS: readonly TelemetryPreset[] = [
  {
    id: 'otlp', name: 'Standard OTLP/HTTP (any OpenTelemetry Collector, Grafana Alloy or compatible receiver)',
    signals: TELEMETRY_SIGNALS, shared: standard,
    note: 'Turn on the receiver’s OTLP HTTP protocol and route each signal to a pipeline.',
    docs: ['https://opentelemetry.io/docs/specs/otlp/', 'https://grafana.com/docs/alloy/latest/reference/components/otelcol/otelcol.receiver.otlp/'],
  },
  {
    id: 'openlit', name: 'OpenLIT', signals: TELEMETRY_SIGNALS, shared: standard,
    note: 'Publish port 4318 of the OpenLIT container.',
    docs: ['https://docs.openlit.io/latest/openlit/otlp-receiver'],
  },
  {
    id: 'victoria', name: 'VictoriaMetrics + VictoriaLogs', signals: ['metrics', 'logs'], endpoints: victoria,
    note: 'These are the single-node ports.', docs: victoriaDocs,
  },
  {
    id: 'victoria-traces', name: 'VictoriaMetrics + VictoriaLogs + VictoriaTraces', signals: TELEMETRY_SIGNALS,
    endpoints: { ...victoria, traces: { port: 10428, path: '/insert/opentelemetry/v1/traces' } },
    note: 'These are the single-node ports.',
    docs: [...victoriaDocs, 'https://docs.victoriametrics.com/victoriatraces/data-ingestion/opentelemetry/'],
  },
  {
    id: 'lgtm', name: 'Grafana otel-lgtm image', signals: TELEMETRY_SIGNALS, shared: standard,
    note: 'Publish port 4318 of the container.',
    docs: ['https://grafana.com/docs/opentelemetry/docker-lgtm/'],
  },
  {
    id: 'grafana-prometheus', name: 'Tempo + Loki + Prometheus', signals: TELEMETRY_SIGNALS,
    endpoints: { ...grafana, metrics: { port: 9090, path: '/api/v1/otlp/v1/metrics' } },
    note: 'Turn on Tempo’s OTLP HTTP receiver, allow_structured_metadata in Loki, and start Prometheus with --web.enable-otlp-receiver.',
    docs: [...grafanaDocs, 'https://prometheus.io/docs/guides/opentelemetry/'],
  },
  {
    id: 'grafana-mimir', name: 'Tempo + Loki + Mimir', signals: TELEMETRY_SIGNALS,
    endpoints: { ...grafana, metrics: { port: 9009, path: '/otlp/v1/metrics' } },
    note: 'Turn on Tempo’s OTLP HTTP receiver and allow_structured_metadata in Loki. With multi-tenancy on, add an X-Scope-OrgID header.',
    docs: [...grafanaDocs, 'https://grafana.com/docs/mimir/latest/references/http-api/',
      'https://grafana.com/docs/mimir/latest/get-started/',
      'https://grafana.com/docs/mimir/latest/manage/secure/authentication-and-authorization/'],
  },
  {
    id: 'jaeger', name: 'Jaeger', signals: ['traces'], shared: standard,
    note: 'Publish port 4318 of the container.',
    docs: ['https://www.jaegertracing.io/docs/latest/architecture/apis/'],
  },
  {
    id: 'langfuse', name: 'Langfuse (self-hosted)', signals: ['traces'],
    shared: { port: 3000, basePath: '/api/public/otel', auth: 'bearer', extraHeaders: ['langfuse-project-id', 'x-langfuse-ingestion-version'] },
    note: 'The token is the secret key (sk-lf-…). Set x-langfuse-ingestion-version to 4.',
    docs: ['https://langfuse.com/integrations/native/opentelemetry', 'https://langfuse.com/faq/all/opentelemetry-logs-metrics-span-links'],
  },
  {
    id: 'phoenix', name: 'Arize Phoenix', signals: ['traces'], shared: { port: 6006 },
    note: 'With authentication on, choose a bearer token and enter a Phoenix API key.',
    docs: ['https://arize.com/docs/phoenix/self-hosting/configuration', 'https://arize.com/docs/phoenix/self-hosting/features/authentication'],
  },
  {
    id: 'signoz', name: 'SigNoz (self-hosted)', signals: TELEMETRY_SIGNALS, shared: standard,
    note: 'Publish port 4318 of the SigNoz collector.',
    docs: ['https://signoz.io/docs/ingestion/self-hosted/overview/'],
  },
  {
    id: 'openobserve', name: 'OpenObserve', signals: TELEMETRY_SIGNALS,
    shared: { port: 5080, basePath: '/api/default', auth: 'basic' },
    note: 'Sign in with your email and password. For another organization, replace default in the base path.',
    docs: ['https://openobserve.ai/docs/ingestion/traces/opentelemetry/', 'https://openobserve.ai/docs/ingestion/logs/otlp/', 'https://openobserve.ai/opentelemetry/dotnet/'],
  },
  {
    id: 'uptrace', name: 'Uptrace', signals: TELEMETRY_SIGNALS,
    shared: { port: 14318, auth: 'header', headerName: 'uptrace-dsn' },
    note: 'The header’s value is the project’s DSN.',
    docs: ['https://uptrace.dev/get/hosted/docker'],
  },
  {
    id: 'elastic', name: 'Elastic APM Server', signals: TELEMETRY_SIGNALS, shared: { port: 8200 },
    note: 'Needs an APM Server that listens without TLS. With a secret token set, choose a bearer token.',
    docs: ['https://www.elastic.co/docs/solutions/observability/apm/opentelemetry-intake-api',
      'https://www.elastic.co/docs/solutions/observability/apm/apm-server/general-configuration-options',
      'https://www.elastic.co/docs/solutions/observability/apm/upstream-opentelemetry-collectors-language-sdks'],
  },
  {
    id: 'mlflow', name: 'MLflow', signals: ['traces'], shared: { port: 5000, extraHeaders: ['x-mlflow-experiment-id'] },
    note: 'The header’s value is the experiment’s ID. The server needs a SQL backend store.',
    docs: ['https://mlflow.org/docs/latest/genai/tracing/opentelemetry/ingest/'],
  },
  {
    id: 'aspire', name: '.NET Aspire dashboard (standalone)', signals: TELEMETRY_SIGNALS, shared: standard,
    note: 'Start the container with -p 4318:18890. With API key authentication on, choose a custom header, x-otlp-api-key.',
    docs: ['https://aspire.dev/dashboard/standalone/', 'https://aspire.dev/dashboard/configuration/'],
  },
  {
    id: 'clickstack', name: 'ClickStack (HyperDX)', signals: TELEMETRY_SIGNALS,
    shared: { port: 4318, auth: 'header', headerName: 'authorization' },
    note: 'The header’s value is the ingestion API key alone, from Team Settings.',
    docs: ['https://clickhouse.com/docs/clickstack/ingesting-data/opentelemetry'],
  },
  {
    id: 'greptimedb', name: 'GreptimeDB', signals: TELEMETRY_SIGNALS,
    shared: { port: 4000, basePath: '/v1/otlp' },
    endpoints: { traces: { port: 4000, path: '/v1/otlp/v1/traces', extraHeaders: ['X-Greptime-Pipeline-Name'] } },
    note: 'Traces need X-Greptime-Pipeline-Name set to greptime_trace_v1. With users set up, choose basic authentication.',
    docs: ['https://docs.greptime.com/user-guide/ingest-data/for-observability/opentelemetry/', 'https://docs.greptime.com/user-guide/traces/read-write/'],
  },
  {
    id: 'seq', name: 'Seq', signals: TELEMETRY_SIGNALS, shared: { port: 5341, basePath: '/ingest/otlp' },
    note: 'With API keys required, choose a custom header, X-Seq-ApiKey.',
    docs: ['https://datalust.co/docs/ingestion-with-opentelemetry', 'https://datalust.co/docs/tracing-from-opentelemetry-sdks',
      'https://datalust.co/docs/metrics-from-opentelemetry-sdks', 'https://datalust.co/docs/getting-started-with-docker'],
  },
  {
    id: 'parseable', name: 'Parseable', signals: TELEMETRY_SIGNALS,
    endpoints: { traces: parseable('traces'), metrics: parseable('metrics'), logs: parseable('logs') },
    note: 'Enter a Parseable API key and a different dataset name in each signal’s X-P-Stream.',
    docs: ['https://www.parseable.com/docs/ingest-data/otel/traces', 'https://www.parseable.com/docs/ingest-data/otel/metrics',
      'https://www.parseable.com/docs/ingest-data/otel/logs'],
  },
  {
    id: 'netdata', name: 'Netdata', signals: TELEMETRY_SIGNALS, shared: standard,
    note: 'Set receivers.otlp.protocols.http.enabled to true: the HTTP listener is off by default.',
    docs: ['https://learn.netdata.cloud/docs/collecting-metrics/opentelemetry'],
  },
  {
    id: 'opik', name: 'Opik (self-hosted)', signals: ['traces'], shared: { port: 5173, basePath: '/api/v1/private/otel' },
    note: 'To choose a project, add a projectName header.',
    docs: ['https://www.comet.com/docs/opik/integrations/opentelemetry'],
  },
  {
    id: 'laminar', name: 'Laminar (self-hosted)', signals: ['traces'], shared: { port: 8000, auth: 'bearer' },
    note: 'The token is the project’s API key.',
    docs: ['https://docs.lmnr.ai/tracing/otel', 'https://docs.lmnr.ai/self-hosting/docker-compose'],
  },
  {
    id: 'langwatch', name: 'LangWatch (self-hosted)', signals: ['traces'], shared: { port: 5560, basePath: '/api/otel', auth: 'bearer' },
    note: 'The token is the project’s API key.',
    docs: ['https://langwatch.ai/docs/integration/opentelemetry/guide', 'https://langwatch.ai/docs/self-hosting/deployment/docker-compose'],
  },
  {
    id: 'skywalking', name: 'Apache SkyWalking', signals: ['traces', 'logs'], shared: { port: 12800 },
    note: 'Add otlp-traces and otlp-logs to enabledHandlers of receiver-otel.',
    docs: ['https://skywalking.apache.org/docs/main/latest/en/setup/backend/otlp-trace/', 'https://skywalking.apache.org/docs/main/latest/en/setup/backend/log-otlp/'],
  },
];

/**
 * The settings a preset stands for. The master switch and the content switches
 * stay as `current` has them, since a preset is about where data goes, never
 * about sending more of it. Every endpoint is reset, so nothing of the previous
 * receiver is left in one.
 */
export function telemetryPresetSettings(preset: TelemetryPreset, current: TelemetrySettings = defaultTelemetrySettings()): TelemetrySettings {
  const config = { ...defaultTelemetrySettings(), enabled: current.enabled, content: { ...current.content } };
  const copy = <T extends Receiver>(e: T) => ({ ...e, extraHeaders: [...e.extraHeaders ?? []] });
  if (preset.shared) Object.assign(config.shared, copy(preset.shared));
  for (const key of preset.signals) {
    const own = preset.endpoints?.[key];
    config[key].enabled = true;
    if (own) Object.assign(config[key], copy(own), { shared: false });
  }
  return config;
}
