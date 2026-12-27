import { SpanKind, SpanStatusCode, TraceFlags, type HrTime } from '@opentelemetry/api';
import { ProtobufLogsSerializer, ProtobufMetricsSerializer, ProtobufTraceSerializer } from '@opentelemetry/otlp-transformer';
import { resourceFromAttributes } from '@opentelemetry/resources';
import type { ReadableLogRecord } from '@opentelemetry/sdk-logs';
import { MeterProvider, MetricReader } from '@opentelemetry/sdk-metrics';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import type { Point, Ref } from './point';
import type { TelemetrySignal } from './contract';

const scope = { name: 'ordewell' };
const common = {
  instrumentationScope: scope, resource: resourceFromAttributes({ 'service.name': 'ordewell' }),
  droppedAttributesCount: 0,
};
const time = (ms: number): HrTime => [Math.floor(ms / 1000), Math.floor((ms % 1000) * 1e6)];
const context = (ref: Ref) => ({ traceId: ref.traceId, spanId: ref.spanId, traceFlags: TraceFlags.SAMPLED });

// IDs exist before the lazy SDK import, even in logs-only mode. Construct the
// SDK snapshots directly so ambient sampling and attribute limits cannot change them.
function span(p: Point): ReadableSpan {
  return {
    ...common, name: p.name, attributes: p.attributes, kind: SpanKind.INTERNAL,
    spanContext: () => context(p), parentSpanContext: p.parent && context(p.parent),
    startTime: time(p.start), endTime: time(p.end), duration: time(p.end - p.start), ended: true,
    status: { code: p.failed ? SpanStatusCode.ERROR : SpanStatusCode.UNSET },
    links: p.links.map(link => ({ context: context(link) })), events: [], droppedEventsCount: 0, droppedLinksCount: 0,
  };
}

function log(p: Point): ReadableLogRecord {
  return {
    ...common, hrTime: time(p.start), hrTimeObserved: time(p.end), body: p.name, spanContext: context(p),
    attributes: {
      ...p.attributes, trace_id: p.traceId, span_id: p.spanId, parent_span_id: p.parent?.spanId ?? '',
      'ordewell.duration_ms': p.end - p.start, ...(p.failed && { 'ordewell.failed': true }),
    },
  };
}

// Collection follows the same cancellation and shutdown deadlines as the other signals.
class Reader extends MetricReader {
  protected async onShutdown() {}
  protected async onForceFlush() {}
}

export function encoder(signal: TelemetrySignal) {
  const reader = signal === 'metrics' ? new Reader() : undefined;
  const provider = reader && new MeterProvider({ resource: common.resource, readers: [reader] });
  const meter = provider?.getMeter(scope.name);
  const events = meter?.createCounter('ordewell.events');
  return {
    partial(body: Uint8Array) {
      const serializer = { traces: ProtobufTraceSerializer, logs: ProtobufLogsSerializer, metrics: ProtobufMetricsSerializer }[signal];
      const partial = serializer.deserializeResponse(body).partialSuccess;
      if (!partial) return;
      const rejected = 'rejectedSpans' in partial ? partial.rejectedSpans
        : 'rejectedLogRecords' in partial ? partial.rejectedLogRecords
        : 'rejectedDataPoints' in partial ? partial.rejectedDataPoints : 0;
      if (rejected || partial.errorMessage) return rejected ?? 0;
    },
    async encode(points: Point[]) {
      if (signal === 'traces') return ProtobufTraceSerializer.serializeRequest(points.map(span));
      if (signal === 'logs') return ProtobufLogsSerializer.serializeRequest(points.map(log));
      for (const p of points) events!.add(1, { event: p.name });
      const { resourceMetrics } = await reader!.collect();
      return ProtobufMetricsSerializer.serializeRequest(resourceMetrics);
    },
    close: () => provider?.shutdown(),
  };
}
