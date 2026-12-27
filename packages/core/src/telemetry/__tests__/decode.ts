import protobuf from 'protobufjs';

// Minimal wire view from opentelemetry-proto's common, trace, logs and
// metrics schemas. Keep the decoder independent of the production SDK.
const schema = protobuf.parse(`
syntax="proto3";
message Export { repeated ResourceGroup groups=1; }
message ResourceGroup { Resource resource=1; repeated Scope scopes=2; }
message Resource { repeated Attr attributes=1; }
message Scope { repeated bytes entries=2; }
message Attr { string key=1; Value value=2; }
message Value { string s=1; bool b=2; int64 i=3; double d=4; }
message Link { bytes traceId=1; bytes spanId=2; }
message Status { int32 code=3; }
message Span {
  bytes traceId=1; bytes spanId=2; bytes parent=4; string name=5;
  fixed64 start=7; fixed64 end=8; repeated Attr attributes=9; repeated Link links=13; Status status=15;
}
message Log { Value body=5; repeated Attr attributes=6; bytes traceId=9; bytes spanId=10; }
message Metric { string name=1; Histogram histogram=9; }
message Histogram { repeated HistogramPoint data=1; }
message HistogramPoint { repeated Attr attributes=9; fixed64 count=4; double sum=5; }
`).root;
type Attr = { key: string; value: { s?: string; b?: boolean; i?: number; d?: number } };
interface Link { traceId: Buffer; spanId: Buffer }
interface Entry extends Link {
  name: string; parent: Buffer; start: string; end: string; links?: Link[]; status?: { code: number };
  attributes: Attr[]; body?: { s: string }; histogram?: { data: { attributes: Attr[]; count: number; sum: number }[] };
}
function read<T>(name: string, bytes: Buffer): T {
  const type = schema.lookupType(name);
  return type.toObject(type.decode(bytes), { longs: String }) as T;
}
export function fields(attributes: Attr[]) {
  return Object.fromEntries(attributes.map(({ key, value }) => [key, value.s ?? value.b ?? value.i ?? value.d]));
}
export function decode(name: 'Span' | 'Log' | 'Metric', bytes: Buffer) {
  const { groups } = read<{ groups: { resource: { attributes: Attr[] }; scopes: { entries: Buffer[] }[] }[] }>('Export', bytes);
  return groups.flatMap(g => g.scopes.flatMap(s => s.entries.map(b => {
    const entry = read<Entry>(name, b);
    return { ...entry, name: entry.body?.s ?? entry.name, service: fields(g.resource.attributes)['service.name'], attrs: fields(entry.attributes ?? []) };
  })));
}
