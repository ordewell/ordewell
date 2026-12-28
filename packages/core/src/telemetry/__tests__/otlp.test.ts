import { expect, it, vi } from 'vitest';
import { EnvConfig } from '../../interfaces/EnvConfig';
import { traceSettings } from '../../plan-utils';
import { exportRequest } from '../protobuf';
import { attrs, decode } from './receiver';

it('keeps receiver settings when off and resets empty fields independently', () => {
  const config = new EnvConfig();
  vi.stubEnv('ORDEWELL_TRACES', 'false');
  vi.stubEnv('ORDEWELL_TRACES_PORT', '6006');
  vi.stubEnv('ORDEWELL_TRACES_PATH', '/x');
  expect(config.traces).toEqual({ enabled: false, port: 6006, path: '/x' });
  vi.stubEnv('ORDEWELL_TRACES', 'true');
  vi.stubEnv('ORDEWELL_TRACES_PORT', '');
  expect(config.traces).toEqual({ enabled: true, port: 4318, path: '/x' });
  vi.stubEnv('ORDEWELL_TRACES_PATH', '');
  expect(config.traces).toEqual({ enabled: true, port: 4318, path: '/v1/traces' });
});

it('rejects invalid ports and paths before export', () => {
  for (const port of [0, 65536, 1.5, null, '1']) expect(traceSettings(true, port)).toBeTypeOf('string');
  for (const path of ['x', '//x', '/\\', '/?', '/#', '/ ', '/\x7f', '/\ud800']) {
    expect(traceSettings(true, 4318, path)).toBeTypeOf('string');
  }
});

it('encodes counts past 2^53 and long text whole, and omits what is no count', () => {
  const [span] = decode(exportRequest('é'.repeat(100), [{
    name: 'Run', trace: Buffer.alloc(16), span: Buffer.alloc(8), start: 1, end: 2, outcome: 'completed',
    attributes: { zero: 0, big: 2 ** 60, negative: -1, fraction: 0.5 },
  }]));
  expect(attrs(span)).toEqual({ 'session.id': 'é'.repeat(100), 'ordewell.outcome': 'completed', zero: 0, big: 2 ** 60 });
});
