import { expect, it } from 'vitest';
import { defaultTelemetrySettings, validateTelemetrySettings, telemetryEndpoint } from '../contract';

it('starts entirely off and resolves a path override independently of credential ownership', () => {
  const settings = defaultTelemetrySettings();
  expect(settings.enabled).toBe(false);
  expect(Object.values(settings.content)).toEqual([false, false, false, false, false, false]);
  expect([settings.traces.enabled, settings.metrics.enabled, settings.logs.enabled]).toEqual([false, false, false]);
  settings.shared.basePath = '/tenant/';
  settings.shared.port = 9000;
  settings.logs.path = '/logs';
  settings.metrics.shared = false;
  const valid = validateTelemetrySettings(settings);
  expect(telemetryEndpoint(valid, 'traces')).toMatchObject({ port: 9000, path: '/tenant/v1/traces', owner: 'shared' });
  expect(telemetryEndpoint(valid, 'logs')).toMatchObject({ port: 9000, path: '/logs', owner: 'shared' });
  expect(telemetryEndpoint(valid, 'metrics')).toMatchObject({ port: 4318, path: '/v1/metrics', owner: 'metrics' });
});

it('rejects unsafe endpoints even while disabled, and secret fields in readable settings', () => {
  const base = defaultTelemetrySettings();
  const invalid = (change: object) => expect(() => validateTelemetrySettings({
    ...base, logs: { ...base.logs, ...change },
  })).toThrow('Invalid telemetry settings');
  for (const path of ['http://localhost', '//host', '/a?b', '/a#', '/a\r\n', '/a b', '/\\evil', '/%0a', '/../x', '/%2fhost']) invalid({ path });
  for (const port of [0, 65536, 1.2, '80']) invalid({ port });
  for (const headerName of ['x a', 'Host', 'cONnection', 'Cookie', 'Proxy-x', 'Transfer-Encoding', 'Content-Type', 'TE',
    'Expect', 'Upgrade', 'Keep-Alive', 'Via', 'Forwarded', 'X-Forwarded-Host', 'Trailer', '__proto__', 'x\n']) {
    invalid({ auth: 'header', headerName });
    invalid({ extraHeaders: [headerName] });
  }
  invalid({ extraHeaders: ['Authorization'] });
  invalid({ extraHeaders: ['X-Test', 'x-test'] });
  invalid({ auth: 'header', headerName: 'X-Key', extraHeaders: ['x-key'] });
  invalid({ token: 'private' });
  invalid({ host: 'localhost' });
});

it('validates individual secret changes without echoing values or allowing header injection', async () => {
  const { validateTelemetrySecrets, validateTelemetrySecretPatch } = await import('../contract');
  const patch = { shared: { token: null, headers: { 'X-Tenant': 'secret', Stream: null } } };
  expect(validateTelemetrySecretPatch(patch)).toEqual(patch);
  expect(() => validateTelemetrySecrets(patch)).toThrow();
  for (const part of [{ token: 'secret\n' }, { user: 'secret:name' }, { password: 'secret\r' },
    { headers: { Host: 'secret' } }, { headers: { Test: 'secret\x00' } }, { headers: { Test: 'x'.repeat(4097) } }]) {
    expect(() => validateTelemetrySecretPatch({ traces: part })).toThrow(/^Invalid telemetry secrets$/);
  }
});
