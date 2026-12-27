import { expect, it } from 'vitest';
import {
  applyTelemetrySecretPatch, defaultTelemetrySettings, savedTelemetrySecrets, telemetryEndpoint,
  validateTelemetrySecretPatch, validateTelemetrySecrets, validateTelemetrySettings,
} from '../contract';

it('starts entirely off', () => {
  const settings = defaultTelemetrySettings();
  expect(validateTelemetrySettings(settings)).toEqual(settings);
  expect([settings.enabled, settings.traces.enabled, settings.metrics.enabled, settings.logs.enabled]).toEqual([false, false, false, false]);
  expect(Object.values(settings.content)).toEqual([false, false, false, false, false, false]);
});

it('resolves every signal by hand: shared, a path of its own on the shared port, or an endpoint of its own', () => {
  const settings = defaultTelemetrySettings();
  Object.assign(settings.shared, { basePath: '/tenant/', port: 9000 });
  settings.logs.path = '/logs';
  settings.metrics.shared = false;
  const valid = validateTelemetrySettings(settings);
  expect(telemetryEndpoint(valid, 'traces')).toEqual({ port: 9000, path: '/tenant/v1/traces', owner: 'shared' });
  expect(telemetryEndpoint(valid, 'logs')).toEqual({ port: 9000, path: '/logs', owner: 'shared' });
  expect(telemetryEndpoint(valid, 'metrics')).toEqual({ port: 4318, path: '/v1/metrics', owner: 'metrics' });
});

it('refuses an endpoint that could leave this machine or forge a request, even while off', () => {
  const base = defaultTelemetrySettings();
  const refuse = (change: object) => expect(() => validateTelemetrySettings({ ...base, logs: { ...base.logs, ...change } }), JSON.stringify(change)).toThrow(/^Invalid telemetry settings/);
  for (const path of ['http://localhost', '//host', 'v1/logs', '/a?b', '/a#', '/a\r\n', '/a b', '/\\evil', '/%0a', '/../x', '/a/./b', '/%2fhost', '/\u0000', '/é']) refuse({ path });
  for (const port of [0, -1, 65536, 1.2, '80', NaN]) refuse({ port });
  for (const name of ['x a', 'x:a', 'x\n', '', 'é', 'Host', 'cONnection', 'Cookie', 'Set-Cookie', 'Proxy-Authorization', 'Transfer-Encoding', 'Content-Type',
    'Content-Length', 'TE', 'Expect', 'Upgrade', 'Keep-Alive', 'Via', 'Forwarded', 'X-Forwarded-Host', 'Trailer', '__proto__']) {
    refuse({ auth: 'header', headerName: name });
    refuse({ extraHeaders: [name] });
  }
  refuse({ extraHeaders: ['Authorization'] });
  refuse({ extraHeaders: ['X-Test', 'x-test'] });
  refuse({ extraHeaders: ['A', 'B', 'C', 'D', 'E'] });
  refuse({ auth: 'header', headerName: 'X-Key', extraHeaders: ['x-key'] });
  refuse({ auth: 'digest' });
  refuse({ host: 'localhost' });
});

it('has no readable place for a secret, and never repeats a value it refuses', () => {
  const base = defaultTelemetrySettings();
  expect(() => validateTelemetrySettings({ ...base, logs: { ...base.logs, token: 'CANARY' } })).toThrow('Invalid telemetry settings: logs');
  expect(() => validateTelemetrySettings({ ...base, logs: { ...base.logs, path: 'CANARY' } })).toThrow(/^Invalid telemetry settings: logs\.path$/);
  for (const fields of [{ token: 'CANARY\n' }, { token: 'CANARYé' }, { user: 'CANARY:x' }, { password: 'CANARY\r' }, { headers: { Host: 'CANARY' } },
    { headers: { 'CANARY x': 'v' } }, { headers: { Test: 'CANARY\x00' } }, { token: 'CANARY'.repeat(1000) }, { other: 'CANARY' }]) {
    const refused = (() => { try { validateTelemetrySecretPatch({ traces: fields }); } catch (err: unknown) { return String(err); } return undefined; })();
    expect(refused, JSON.stringify(fields).slice(0, 80)).toMatch(/Invalid telemetry secrets/);
    expect(refused).not.toContain('CANARY');
  }
});

it('sets, replaces and removes one secret at a time, and reads back only which are saved', () => {
  const saved = validateTelemetrySecrets({ shared: { token: 'one', headers: { 'X-Tenant': 'acme', Stream: 's' } }, logs: { user: 'me', password: 'pä ss' } });
  const patch = validateTelemetrySecretPatch({ shared: { token: 'two', headers: { Stream: null } }, logs: { user: null, password: null }, traces: { token: 'three' } });
  const next = applyTelemetrySecretPatch(saved, patch);
  expect(next).toEqual({ shared: { token: 'two', headers: { 'X-Tenant': 'acme' } }, traces: { token: 'three' } });
  expect(savedTelemetrySecrets(next)).toEqual({ shared: { token: true, headers: { 'X-Tenant': true } }, traces: { token: true } });
  expect(applyTelemetrySecretPatch(next, { shared: { headers: { 'X-Tenant': null } } })).toEqual({ shared: { token: 'two' }, traces: { token: 'three' } });
  expect(() => validateTelemetrySecrets({ shared: { token: null } })).toThrow();
});
