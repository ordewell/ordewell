import { defaultTelemetrySettings, TELEMETRY_SIGNALS, type TelemetryAuth, type TelemetrySignal } from './contract';

interface Receiver {
  port: number;
  auth?: TelemetryAuth;
  headerName?: string;
  extraHeaders?: readonly string[];
}

export interface TelemetryPreset {
  id: string;
  name: string;
  signals: readonly TelemetrySignal[];
  shared?: Receiver & { basePath?: string };
  endpoints?: Partial<Record<TelemetrySignal, Receiver & { path: string }>>;
  note: string;
  docs: readonly string[];
}

const standard = { port: 4318 };
const victoria = {
  metrics: { port: 8428, path: '/opentelemetry/v1/metrics' },
  logs: { port: 9428, path: '/insert/opentelemetry/v1/logs' },
};
const victoriaDocs = [
  'https://docs.victoriametrics.com/url-examples/#opentelemetryv1metrics',
  'https://docs.victoriametrics.com/victorialogs/data-ingestion/opentelemetry/',
];
const grafana = {
  traces: { port: 4318, path: '/v1/traces' },
  logs: { port: 3100, path: '/otlp/v1/logs' },
};
const grafanaDocs = [
  'https://grafana.com/docs/tempo/latest/set-up-for-tracing/instrument-send/set-up-collector/otel-collector/',
  'https://grafana.com/docs/loki/latest/reference/loki-http-api/',
];

export const TELEMETRY_PRESETS: readonly TelemetryPreset[] = [
  {
    id: 'otlp', name: 'Standard OTLP/HTTP · OpenTelemetry Collector, Grafana Alloy and compatible receivers',
    signals: TELEMETRY_SIGNALS, shared: standard,
    note: 'Enable the OTLP HTTP receiver and connect each signal to a pipeline.',
    docs: ['https://opentelemetry.io/docs/specs/otlp/', 'https://grafana.com/docs/alloy/latest/reference/components/otelcol/otelcol.receiver.otlp/'],
  },
  {
    id: 'openlit', name: 'OpenLIT', signals: TELEMETRY_SIGNALS, shared: standard,
    note: 'Expose the built-in OTLP HTTP receiver on the host.',
    docs: ['https://www.openlit.io/sandbox', 'https://github.com/openlit/openlit/releases'],
  },
  {
    id: 'victoria', name: 'VictoriaMetrics + VictoriaLogs', signals: ['metrics', 'logs'], endpoints: victoria,
    note: 'Use the single-node HTTP ports.', docs: victoriaDocs,
  },
  {
    id: 'victoria-traces', name: 'VictoriaMetrics + VictoriaLogs + VictoriaTraces', signals: TELEMETRY_SIGNALS,
    endpoints: { ...victoria, traces: { port: 10428, path: '/insert/opentelemetry/v1/traces' } },
    note: 'Use the single-node HTTP ports.',
    docs: [...victoriaDocs, 'https://docs.victoriametrics.com/victoriatraces/data-ingestion/opentelemetry/'],
  },
  {
    id: 'lgtm', name: 'Grafana otel-lgtm', signals: TELEMETRY_SIGNALS, shared: standard,
    note: 'Publish the container’s HTTP port 4318.',
    docs: ['https://grafana.com/docs/opentelemetry/docker-lgtm/'],
  },
  {
    id: 'grafana-prometheus', name: 'Tempo + Loki + Prometheus', signals: TELEMETRY_SIGNALS,
    endpoints: { ...grafana, metrics: { port: 9090, path: '/api/v1/otlp/v1/metrics' } },
    note: 'Enable OTLP HTTP in Tempo, structured metadata in Loki and --web.enable-otlp-receiver in Prometheus.',
    docs: [...grafanaDocs, 'https://prometheus.io/docs/guides/opentelemetry/'],
  },
  {
    id: 'grafana-mimir', name: 'Tempo + Loki + Mimir', signals: TELEMETRY_SIGNALS,
    endpoints: { ...grafana, metrics: { port: 9009, path: '/otlp/v1/metrics', extraHeaders: ['X-Scope-OrgID'] } },
    note: 'Enable OTLP HTTP in Tempo and structured metadata in Loki. Remove X-Scope-OrgID for single-tenant Mimir.',
    docs: [...grafanaDocs, 'https://grafana.com/docs/mimir/latest/references/http-api/',
      'https://grafana.com/docs/mimir/latest/manage/secure/authentication-and-authorization/'],
  },
  {
    id: 'jaeger', name: 'Jaeger', signals: ['traces'], shared: standard,
    note: 'Expose the collector’s OTLP HTTP port.',
    docs: ['https://www.jaegertracing.io/docs/2.23/architecture/apis/'],
  },
  {
    id: 'langfuse', name: 'Langfuse (self-hosted)', signals: ['traces'],
    shared: { port: 3000, basePath: '/api/public/otel', auth: 'basic' },
    note: 'Use the public key as the username and the secret key as the password.',
    docs: ['https://langfuse.com/integrations/native/opentelemetry', 'https://langfuse.com/faq/all/opentelemetry-logs-metrics-span-links'],
  },
  {
    id: 'phoenix', name: 'Arize Phoenix', signals: ['traces'], shared: { port: 6006 },
    note: 'Select bearer authentication if Phoenix requires an API key.',
    docs: ['https://arize.com/docs/phoenix/self-hosting/configuration', 'https://arize.com/docs/phoenix/self-hosting/features/authentication'],
  },
  {
    id: 'signoz', name: 'SigNoz (self-hosted)', signals: TELEMETRY_SIGNALS, shared: standard,
    note: 'Expose the local SigNoz collector’s HTTP port.',
    docs: ['https://signoz.io/docs/ingestion/self-hosted/overview/'],
  },
  {
    id: 'openobserve', name: 'OpenObserve', signals: TELEMETRY_SIGNALS,
    shared: { port: 5080, basePath: '/api/default', auth: 'basic' },
    note: 'Replace default in the base path with your organization.',
    docs: ['https://openobserve.ai/opentelemetry/dotnet/', 'https://openobserve.ai/docs/ingestion/logs/otlp/'],
  },
  {
    id: 'uptrace', name: 'Uptrace', signals: TELEMETRY_SIGNALS,
    shared: { port: 14318, auth: 'header', headerName: 'uptrace-dsn' },
    note: 'Enter the full project DSN as the header value.',
    docs: ['https://uptrace.dev/get/hosted/docker', 'https://uptrace.dev/ingest/opentelemetry'],
  },
  {
    id: 'elastic', name: 'Elastic APM Server', signals: TELEMETRY_SIGNALS, shared: { port: 8200 },
    note: 'Use a local APM Server with plain HTTP enabled.',
    docs: ['https://www.elastic.co/docs/solutions/observability/apm/opentelemetry-intake-api'],
  },
  {
    id: 'mlflow', name: 'MLflow', signals: ['traces'], shared: { port: 5000, extraHeaders: ['x-mlflow-experiment-id'] },
    note: 'Enter the target experiment ID in the extra header.',
    docs: ['https://mlflow.org/docs/latest/genai/tracing/opentelemetry/ingest/'],
  },
  {
    id: 'aspire', name: '.NET Aspire dashboard', signals: TELEMETRY_SIGNALS, shared: { port: 18890 },
    note: 'Expose standalone port 18890. If API key authentication is enabled, add x-otlp-api-key.',
    docs: ['https://aspire.dev/dashboard/configuration/', 'https://aspire.dev/dashboard/enable-browser-telemetry/'],
  },
  {
    id: 'clickstack', name: 'ClickStack', signals: TELEMETRY_SIGNALS,
    shared: { port: 4318, auth: 'header', headerName: 'Authorization' },
    note: 'Enter the ingestion API key without a prefix.',
    docs: ['https://clickhouse.com/docs/clickstack/ingesting-data/opentelemetry'],
  },
];

export function telemetryPresetSettings(preset: TelemetryPreset) {
  const config = defaultTelemetrySettings();
  const copy = <T extends Receiver>(e: T) => ({ ...e, extraHeaders: [...e.extraHeaders ?? []] });
  if (preset.shared) Object.assign(config.shared, copy(preset.shared));
  for (const key of preset.signals) {
    const own = preset.endpoints?.[key];
    config[key].enabled = true;
    if (own) Object.assign(config[key], copy(own), { shared: false });
  }
  return config;
}
