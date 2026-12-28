import protobuf from 'protobufjs';

// The parts of opentelemetry-proto's common, trace, logs and metrics schemas
// the tests read, written out here so that the decoder shares nothing with the
// SDK that encoded.
const schema = protobuf.parse(`
syntax="proto3";
message Export { repeated ResourceGroup groups=1; }
message ResourceGroup { Resource resource=1; repeated Scope scopes=2; }
message Resource { repeated Attr attributes=1; }
message Scope { repeated bytes entries=2; }
message Attr { string key=1; Value value=2; }
message Value { oneof value { string s=1; bool b=2; int64 i=3; double d=4; } }
message Link { bytes traceId=1; bytes spanId=2; repeated Attr attributes=4; }
message Status { int32 code=3; }
message Span {
  bytes traceId=1; bytes spanId=2; bytes parent=4; string name=5;
  fixed64 start=7; fixed64 end=8; repeated Attr attributes=9; repeated Link links=13; Status status=15;
}
message Log { int32 severity=2; Value body=5; repeated Attr attributes=6; bytes traceId=9; bytes spanId=10; }
message Metric { string name=1; Sum sum=7; Histogram histogram=9; }
message Sum { repeated SumPoint data=1; }
message SumPoint { sfixed64 count=6; repeated Attr attributes=7; }
message Histogram { repeated HistogramPoint data=1; }
message HistogramPoint { repeated Attr attributes=9; fixed64 count=4; double sum=5; }
`).root;
type Attr = { key: string; value: { s?: string; b?: boolean; i?: string; d?: number } };
interface Link { traceId: Buffer; spanId: Buffer; attributes?: Attr[] }
interface MetricPoint { attributes: Attr[]; count: string; sum?: number }
interface Entry extends Link {
  name: string; parent?: Buffer; start: string; end: string; links?: Link[]; status?: { code?: number }; severity?: number;
  attributes?: Attr[]; body?: { s: string }; histogram?: { data: MetricPoint[] }; sum?: { data: MetricPoint[] };
}
function read<T>(name: string, bytes: Buffer): T {
  const type = schema.lookupType(name);
  return type.toObject(type.decode(bytes), { longs: String }) as T;
}
function fields(attributes: Attr[]) {
  return Object.fromEntries(attributes.map(({ key, value }) => [key, value.s ?? value.b ?? (value.i === undefined ? value.d : Number(value.i))]));
}
const hex = (bytes?: Buffer) => bytes?.toString('hex') ?? '';

export function decode(name: 'Span' | 'Log' | 'Metric', bytes: Buffer) {
  const { groups } = read<{ groups: { resource: { attributes: Attr[] }; scopes: { entries: Buffer[] }[] }[] }>('Export', bytes);
  return groups.flatMap(g => g.scopes.flatMap(s => s.entries.map(b => {
    const e = read<Entry>(name, b);
    return {
      name: e.body?.s ?? e.name, resource: fields(g.resource.attributes), attrs: fields(e.attributes ?? []), severity: e.severity,
      trace: hex(e.traceId), span: hex(e.spanId), parent: hex(e.parent), links: (e.links ?? []).map(l => [hex(l.traceId), hex(l.spanId)]),
      /** The span each kind of link names. */
      linked: Object.fromEntries((e.links ?? []).map(l => [String(fields(l.attributes ?? [])['ordewell.link']), hex(l.spanId)])),
      failed: e.status?.code === 2, start: BigInt(e.start ?? 0), end: BigInt(e.end ?? 0),
      points: (e.histogram ?? e.sum)?.data.map(p => ({ count: Number(p.count), sum: p.sum, labels: fields(p.attributes) })) ?? [],
    };
  })));
}
