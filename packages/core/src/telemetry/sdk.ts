import { randomUUID } from 'node:crypto';
import { SpanKind, SpanStatusCode, TraceFlags, type HrTime } from '@opentelemetry/api';
import {
  JsonLogsSerializer, JsonMetricsSerializer, JsonTraceSerializer, ProtobufLogsSerializer, ProtobufMetricsSerializer, ProtobufTraceSerializer,
} from '@opentelemetry/otlp-transformer';
import { resourceFromAttributes } from '@opentelemetry/resources';
import type { ReadableLogRecord } from '@opentelemetry/sdk-logs';
import { MeterProvider, PeriodicExportingMetricReader, type PushMetricExporter } from '@opentelemetry/sdk-metrics';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import { attributesOf, type Point, type Ref } from './point';
import type { TelemetrySignal } from './contract';

// The only module that loads the OpenTelemetry SDK. It is imported once there
// is something to send.

const scope = { name: 'ordewell' };
const common = {
  instrumentationScope: scope,
  // Two hosts count the same metrics at once (a daemon, an editor). Without an
  // id of its own, each would read as the other's counter reset.
  resource: resourceFromAttributes({ 'service.name': 'ordewell', 'service.instance.id': randomUUID() }),
  droppedAttributesCount: 0,
};
const time = (ms: number): HrTime => [Math.floor(ms / 1000), Math.floor((ms % 1000) * 1e6)];
const context = (ref: Ref) => ({ traceId: ref.traceId, spanId: ref.spanId, traceFlags: TraceFlags.SAMPLED });

// Ids exist before the SDK is loaded, logs carry them when traces are off, and
// a link names a span of an earlier process. A Tracer mints its own ids and
// reads OTEL_* limits and samplers, so its finished form is built directly.
function span(p: Point): ReadableSpan {
  return {
    ...common, name: p.name, attributes: attributesOf(p), kind: SpanKind.INTERNAL,
    spanContext: () => context(p), parentSpanContext: p.parent && context(p.parent),
    startTime: time(p.start), endTime: time(p.end), duration: time(p.end - p.start), ended: true,
    status: { code: p.failed ? SpanStatusCode.ERROR : SpanStatusCode.UNSET },
    links: p.links.map(link => ({ context: context(link), attributes: { 'ordewell.link': link.rel } })), events: [], droppedEventsCount: 0, droppedLinksCount: 0,
  };
}

/** The ids are attributes too: with logs alone, some receivers let only those be searched. */
function log(p: Point): ReadableLogRecord {
  return {
    ...common, hrTime: time(p.start), hrTimeObserved: time(p.end), body: p.name, spanContext: context(p),
    // INFO and ERROR of @opentelemetry/api-logs.
    ...(p.failed ? { severityNumber: 17, severityText: 'ERROR' } : { severityNumber: 9, severityText: 'INFO' }),
    attributes: {
      ...attributesOf(p), trace_id: p.traceId, span_id: p.spanId, parent_span_id: p.parent?.spanId ?? '',
      'ordewell.duration_ms': p.end - p.start,
    },
  };
}

export function encode(signal: 'traces' | 'logs', points: Point[]): Uint8Array | undefined {
  return signal === 'traces' ? ProtobufTraceSerializer.serializeRequest(points.map(span)) : ProtobufLogsSerializer.serializeRequest(points.map(log));
}

const answers = {
  traces: [ProtobufTraceSerializer, JsonTraceSerializer], logs: [ProtobufLogsSerializer, JsonLogsSerializer], metrics: [ProtobufMetricsSerializer, JsonMetricsSerializer],
} as const;

/** How many records a 2xx answer says were refused; undefined when all were taken. Throws on an answer that is not OTLP's. */
export function rejected(signal: TelemetrySignal, body: Uint8Array, contentType = ''): number | undefined {
  const json = contentType.includes('json');
  if (!json && !contentType.includes('protobuf')) throw new Error('not an OTLP answer');
  const partial = answers[signal][json ? 1 : 0].deserializeResponse(body).partialSuccess;
  if (!partial) return undefined;
  const count = Number('rejectedSpans' in partial ? partial.rejectedSpans : 'rejectedLogRecords' in partial ? partial.rejectedLogRecords
    : 'rejectedDataPoints' in partial ? partial.rejectedDataPoints : 0);
  return count || partial.errorMessage ? count || 0 : undefined;
}

// Labels are the operation, the provider and the model: no session, task, path
// or text. The SDK folds any series past this many into one of its own.
const MAX_SERIES = 200;
// As the GenAI semantic conventions advise for each histogram.
const SECONDS = [0.01, 0.02, 0.04, 0.08, 0.16, 0.32, 0.64, 1.28, 2.56, 5.12, 10.24, 20.48, 40.96, 81.92];
const TOKENS = Array.from({ length: 14 }, (_, i) => 4 ** i);

/** The SDK's own aggregation and periodic reader, over a transport that keeps this module's network rules. */
export function meters(deliver: (body: Uint8Array, measurements: number) => Promise<boolean>, intervalMs: number) {
  const exporter: PushMetricExporter = {
    export(metrics, done) {
      // ExportResultCode: 0 is success, 1 failure.
      const finish = (ok: boolean) => done({ code: ok ? 0 : 1 });
      try {
        const body = ProtobufMetricsSerializer.serializeRequest(metrics);
        const sent = metrics.scopeMetrics.flatMap(scoped => scoped.metrics).reduce((sum, { dataPoints }) => sum + dataPoints.length, 0);
        if (body) deliver(body, sent).then(finish, () => finish(false));
        else finish(false);
      } catch { finish(false); }
    },
    forceFlush: async () => {},
    shutdown: async () => {},
  };
  const reader = new PeriodicExportingMetricReader({
    exporter, exportIntervalMillis: intervalMs, exportTimeoutMillis: intervalMs, cardinalityLimits: { default: MAX_SERIES },
  });
  const provider = new MeterProvider({ resource: common.resource, readers: [reader] });
  const meter = provider.getMeter(scope.name);
  const events = meter.createCounter('ordewell.events', { description: 'What Ordewell observed, by name' });
  const calls = meter.createHistogram('gen_ai.client.operation.duration', { unit: 's', advice: { explicitBucketBoundaries: SECONDS } });
  const steps = meter.createHistogram('ordewell.operation.duration', { unit: 's', advice: { explicitBucketBoundaries: [...SECONDS, 300, 1200, 3600, 14400] } });
  const tokens = meter.createHistogram('gen_ai.client.token.usage', { unit: '{token}', advice: { explicitBucketBoundaries: TOKENS } });
  return {
    record({ name, attributes: a, start, end, failed, logOnly }: Point) {
      events.add(1, { event: name });
      const labels = Object.fromEntries(['gen_ai.operation.name', 'gen_ai.provider.name', 'gen_ai.request.model', 'gen_ai.response.model']
        .flatMap(key => a[key] === undefined ? [] : [[key, a[key]]]));
      if (name === 'usage') {
        for (const type of ['input', 'output']) {
          const count = a[`gen_ai.usage.${type}_tokens`];
          // A turn's remainder is no call's size: its own series, so the calls' distribution stays true and the two still add up.
          if (typeof count === 'number') tokens.record(count, { ...labels, 'gen_ai.token.type': type, 'ordewell.aggregate': a['ordewell.aggregate'] });
        }
      } else if (!logOnly) {
        const seconds = (end - start) / 1000;
        const outcome = failed ? { 'error.type': '_OTHER' } : {};
        if (a['gen_ai.operation.name'] !== undefined) calls.record(seconds, { ...labels, ...outcome });
        else steps.record(seconds, { 'ordewell.operation': name, ...outcome });
      }
    },
    flush: () => reader.forceFlush(),
    shutdown: () => provider.shutdown(),
  };
}
