import { expect, it } from 'vitest';
import { TELEMETRY_SIGNALS, telemetryEndpoint, validateTelemetrySettings } from '../contract';
import { TELEMETRY_PRESETS, telemetryPresetSettings } from '../presets';

it('targets only the documented receivers and never opts in to content', () => {
  const standard = ['4318/v1/traces', '4318/v1/metrics', '4318/v1/logs'];
  const victoria = ['8428/opentelemetry/v1/metrics', '9428/insert/opentelemetry/v1/logs'];
  const addresses: Record<string, string[]> = {};
  for (const preset of TELEMETRY_PRESETS) {
    expect(preset.docs[0]).toMatch(/^https:\/\//);
    expect(addresses[preset.id]).toBeUndefined();
    const config = validateTelemetrySettings(telemetryPresetSettings(preset));
    expect(config.enabled).toBe(false);
    expect(Object.values(config.content).some(Boolean)).toBe(false);
    addresses[preset.id] = TELEMETRY_SIGNALS.filter(key => config[key].enabled).map(key => {
      const { port, path } = telemetryEndpoint(config, key);
      return String(port) + path;
    });
  }
  expect(addresses).toEqual({
    otlp: standard, openlit: standard, clickstack: standard, victoria, 'victoria-traces': ['10428/insert/opentelemetry/v1/traces', ...victoria],
    lgtm: standard,
    'grafana-prometheus': ['4318/v1/traces', '9090/api/v1/otlp/v1/metrics', '3100/otlp/v1/logs'],
    'grafana-mimir': ['4318/v1/traces', '9009/otlp/v1/metrics', '3100/otlp/v1/logs'],
    jaeger: ['4318/v1/traces'], langfuse: ['3000/api/public/otel/v1/traces'], phoenix: ['6006/v1/traces'],
    signoz: standard, openobserve: ['5080/api/default/v1/traces', '5080/api/default/v1/metrics', '5080/api/default/v1/logs'],
    uptrace: ['14318/v1/traces', '14318/v1/metrics', '14318/v1/logs'],
    elastic: ['8200/v1/traces', '8200/v1/metrics', '8200/v1/logs'], mlflow: ['5000/v1/traces'],
    aspire: ['18890/v1/traces', '18890/v1/metrics', '18890/v1/logs'],
  });
});
