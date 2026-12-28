import { expect, it, vi } from 'vitest';
import { EnvConfig } from '../../interfaces/EnvConfig';
import { parseOtlp, serializeOtlp } from '../../plan-utils';
import { exportRequest } from '../protobuf';
import { attrs, decode } from './receiver';

it('accepts only local trace endpoints and saves known targets by id', () => {
  expect(parseOtlp('')).toBeUndefined();
  const standard = { port: 4318, path: '/v1/traces' };
  expect(parseOtlp('otlp')).toEqual(standard);
  expect(serializeOtlp(standard)).toBe('otlp');
  expect(parseOtlp('{"traces":{"port":1}}')).toEqual({ ...standard, port: 1 });
  expect(parseOtlp('{"traces":{"path":"/x"}}')).toEqual({ ...standard, path: '/x' });
  expect(serializeOtlp({ port: 65535, path: '/x' })).toBe('{"traces":{"port":65535,"path":"/x"}}');
  for (const raw of ['other', '{', '{}', 'null', '{"traces":{},"host":"x"}',
    ...[{ host: 'x' }, ...[0, 65536, 1.5, null, '1'].map(port => ({ port })),
      ...['', 'x', '//x', '/\\', '/?', '/#', '/ ', '/\x7f', '/\ud800'].map(path => ({ path })),
    ].map(traces => JSON.stringify({ traces }))]) expect(parseOtlp(raw)).toBeTypeOf('string');
});

it('names a target the environment spells out, as every surface saves it', () => {
  vi.stubEnv('ORDEWELL_OTLP', '{"traces":{"port":4318}}');
  expect(new EnvConfig().otlp).toBe('otlp');
});

it('encodes counts past 2^53 and long text whole, and omits what is no count', () => {
  const [span] = decode(exportRequest('é'.repeat(100), [{
    name: 'Run', trace: Buffer.alloc(16), span: Buffer.alloc(8), start: 1, end: 2, outcome: 'completed',
    attributes: { zero: 0, big: 2 ** 60, negative: -1, fraction: 0.5 },
  }]));
  expect(attrs(span)).toEqual({ 'session.id': 'é'.repeat(100), 'ordewell.outcome': 'completed', zero: 0, big: 2 ** 60 });
});
