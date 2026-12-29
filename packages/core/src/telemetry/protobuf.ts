// OTLP trace.proto and common.proto. All tags here fit in one byte.
export interface Ref { trace: Buffer; span: Buffer }
export interface Span extends Ref {
  name: string; parent?: Buffer; start: number; end: number; outcome: string;
  attributes?: Record<string, string | number | undefined>;
  links?: Ref[];
}

function integer(value: number): number[] {
  const bytes = [];
  while (value >= 128) {
    bytes.push((value & 127) | 128);
    value = Math.floor(value / 128);
  }
  return [...bytes, value & 127];
}

function field(tag: number, ...parts: (string | Buffer)[]): Buffer {
  const data = Buffer.concat(parts.map(p => typeof p === 'string' ? Buffer.from(p) : p));
  return Buffer.concat([Buffer.from([tag * 8 + 2, ...integer(data.length)]), data]);
}

function time(tag: number, ms: number): Buffer {
  const data = Buffer.alloc(9, tag * 8 + 1);
  data.writeBigUInt64LE(BigInt(ms) * 1_000_000n, 1);
  return data;
}

function attribute(tag: number, key: string, value: string | number): Buffer {
  return field(tag, field(1, key), field(2, typeof value === 'string' ? field(1, value) : Buffer.from([24, ...integer(value)])));
}

function encode(s: Span, session: string): Buffer {
  const ok = s.outcome === 'completed' || s.outcome === 'passed' || s.outcome === 'skipped';
  return field(2, field(1, s.trace), field(2, s.span), ...(s.parent ? [field(4, s.parent)] : []),
    field(5, s.name), Buffer.from([48, 1]), time(7, s.start), time(8, s.end),
    attribute(9, 'session.id', session), attribute(9, 'ordewell.outcome', s.outcome),
    ...Object.entries(s.attributes ?? {}).flatMap(([k, v]) => v === undefined || (typeof v === 'number' && !(Number.isInteger(v) && v >= 0 && v < 2 ** 63)) ? [] : [attribute(9, k, v)]),
    ...(s.links ?? []).map(l => field(13, field(1, l.trace), field(2, l.span))),
    ...(s.outcome === 'stopped' || s.outcome === 'awaiting_user' ? [] : [field(15, Buffer.from([24, ok ? 1 : 2]))]));
}

export function exportRequest(session: string, spans: Span[]): Buffer {
  return field(1, field(1, attribute(1, 'service.name', 'ordewell')), field(2, ...spans.map(s => encode(s, session))));
}
