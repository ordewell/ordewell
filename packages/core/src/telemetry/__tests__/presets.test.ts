import { expect, it } from 'vitest';
import { defaultTelemetrySettings, TELEMETRY_SIGNALS, telemetryEndpoint, validateTelemetrySettings } from '../contract';
import { TELEMETRY_PRESETS, telemetryPresetSettings } from '../presets';

const standard = ['4318/v1/traces', '4318/v1/metrics', '4318/v1/logs'];
const victoria = ['8428/opentelemetry/v1/metrics', '9428/insert/opentelemetry/v1/logs'];
/** Written out from each receiver's own documentation. */
const ADDRESSES: Record<string, string[]> = {
  otlp: standard, openlit: standard, lgtm: standard, signoz: standard, clickstack: standard, aspire: standard, netdata: standard,
  victoria, 'victoria-traces': ['10428/insert/opentelemetry/v1/traces', ...victoria],
  'grafana-prometheus': ['4318/v1/traces', '9090/api/v1/otlp/v1/metrics', '3100/otlp/v1/logs'],
  'grafana-mimir': ['4318/v1/traces', '9009/otlp/v1/metrics', '3100/otlp/v1/logs'],
  jaeger: ['4318/v1/traces'], langfuse: ['3000/api/public/otel/v1/traces'], phoenix: ['6006/v1/traces'],
  openobserve: ['5080/api/default/v1/traces', '5080/api/default/v1/metrics', '5080/api/default/v1/logs'],
  uptrace: ['14318/v1/traces', '14318/v1/metrics', '14318/v1/logs'],
  elastic: ['8200/v1/traces', '8200/v1/metrics', '8200/v1/logs'], mlflow: ['5000/v1/traces'],
  greptimedb: ['4000/v1/otlp/v1/traces', '4000/v1/otlp/v1/metrics', '4000/v1/otlp/v1/logs'],
  seq: ['5341/ingest/otlp/v1/traces', '5341/ingest/otlp/v1/metrics', '5341/ingest/otlp/v1/logs'],
  parseable: ['8000/v1/traces', '8000/v1/metrics', '8000/v1/logs'],
  opik: ['5173/api/v1/private/otel/v1/traces'], laminar: ['8000/v1/traces'], langwatch: ['5560/api/otel/v1/traces'],
  skywalking: ['12800/v1/traces', '12800/v1/logs'],
};

it('has an expected address for every entry, each with its own id', () => {
  expect(TELEMETRY_PRESETS.map(p => p.id).sort()).toEqual(Object.keys(ADDRESSES).sort());
});

it.each(TELEMETRY_PRESETS.map(p => [p.id, p] as const))('%s is valid, leads where its documentation says and turns no content on', (id, preset) => {
  const config = validateTelemetrySettings(telemetryPresetSettings(preset));
  const on = TELEMETRY_SIGNALS.filter(key => config[key].enabled);
  expect(on).toEqual(TELEMETRY_SIGNALS.filter(key => preset.signals.includes(key)));
  expect(on.map(key => { const { port, path } = telemetryEndpoint(config, key); return port + path; })).toEqual(ADDRESSES[id]);
  expect(config.enabled).toBe(false);
  expect(Object.values(config.content)).not.toContain(true);
  expect(preset.note).toMatch(/\.$/);
  expect(preset.docs.length).toBeGreaterThan(0);
  for (const url of preset.docs) expect(url).toMatch(/^https:\/\//);
});

it('keeps the user\'s own switches, and nothing of the endpoint before it', () => {
  const current = defaultTelemetrySettings();
  current.enabled = true;
  current.content.prompts = true;
  Object.assign(current.logs, { enabled: true, shared: false, port: 1, path: '/old', auth: 'header', headerName: 'X-Old' });
  const jaeger = telemetryPresetSettings(TELEMETRY_PRESETS.find(p => p.id === 'jaeger')!, current);
  expect(jaeger).toEqual({ ...defaultTelemetrySettings(), enabled: true, content: current.content, traces: { ...defaultTelemetrySettings().traces, enabled: true } });
});
