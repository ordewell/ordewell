# Local trace export

Trace export is off by default. When enabled, Ordewell sends traces at the
end of each run using OTLP/HTTP with Protobuf. The address is always
`127.0.0.1` on the machine running the plan. You can set the port and HTTP
path. Changes take effect from the next run. If the receiver is down, the
run goes on and those traces are lost, as are those still being sent when
Ordewell quits.

## What is sent

Traces contain spans for the run, its numbered tasks (such as `T0001`), and
their attempts. Spans carry start and end times, status, and the session ID.
Attempt spans include the agent, model, and input and output token counts
when available. Within a run, links connect tasks to their dependencies
and retries to the preceding attempt. A child run links to its parent task.
Separate runs of the same plan share a session ID and have no links between them.

Ordewell never includes task titles, prompts, replies, error text, or file
and workspace paths in the trace payload.

## Turn it on

In the desktop app or VS Code Settings panel, open **Run** and turn on
**Send run traces to a local receiver**. In the terminal, open `/settings`
and turn on the same switch. **Port** and **Path** appear below it.

The default port is `4318` and the default path is `/v1/traces`. Clear
either field to restore its default. Turning export off keeps both values.

Run `ordewell traces` to see all three values. Use `ordewell traces on`
or `ordewell traces off` to switch export on or off. To enable export to
a local Phoenix receiver, run `ordewell traces on --port 6006 --path /v1/traces`.
You can also set either option on its own without changing the switch.

The saved settings are `ORDEWELL_TRACES` (`true` or `false`),
`ORDEWELL_TRACES_PORT` and `ORDEWELL_TRACES_PATH`. In VS Code user settings,
use `ordewell.traces.enabled`, `ordewell.traces.port` and `ordewell.traces.path`.

A receiver can pass traces on to other servers, and you configure forwarding
in the receiver outside Ordewell.

## Local receivers

These receivers accept OTLP/HTTP Protobuf traces without a key or extra
headers in their local configurations. Enable the OTLP HTTP receiver and
trace pipeline where required. Ports are defaults. If you map a container
port, use the port published on the host, such as `4318` for Aspire's
documented Docker mapping.

| Receiver | Default port | Path |
| --- | --- | --- |
| [OpenTelemetry Collector](https://opentelemetry.io/docs/collector/configuration/) or [Grafana Alloy](https://grafana.com/docs/alloy/latest/reference/components/otelcol/otelcol.receiver.otlp/) | 4318 | `/v1/traces` |
| [OpenLIT](https://docs.openlit.io/latest/openlit/otlp-receiver) | 4318 | `/v1/traces` |
| [VictoriaTraces](https://docs.victoriametrics.com/victoriatraces/data-ingestion/opentelemetry/) | 10428 | `/insert/opentelemetry/v1/traces` |
| [Grafana otel-lgtm image](https://grafana.com/docs/opentelemetry/docker-lgtm/) | 4318 | `/v1/traces` |
| [Grafana Tempo](https://grafana.com/docs/tempo/latest/configuration/) with OTLP HTTP enabled | 4318 | `/v1/traces` |
| [Jaeger](https://www.jaegertracing.io/docs/latest/architecture/apis/) | 4318 | `/v1/traces` |
| [Arize Phoenix](https://arize.com/docs/phoenix/self-hosting/configuration) | 6006 | `/v1/traces` |
| [SigNoz (self-hosted)](https://signoz.io/docs/ingestion/self-hosted/overview/) | 4318 | `/v1/traces` |
| [Elastic APM Server](https://www.elastic.co/docs/solutions/observability/apm/opentelemetry-intake-api) with local HTTP and no intake authentication | 8200 | `/v1/traces` |
| [.NET Aspire dashboard (standalone)](https://aspire.dev/dashboard/configuration/) | 18890 | `/v1/traces` |
| [Seq](https://datalust.co/docs/tracing-from-opentelemetry-sdks) with API keys optional for ingestion | 5341 | `/ingest/otlp/v1/traces` |
| [Netdata](https://learn.netdata.cloud/docs/opentelemetry/otlp-ingestion) with OTLP HTTP enabled | 4318 | `/v1/traces` |
| [Opik (self-hosted)](https://www.comet.com/docs/opik/integrations/opentelemetry) | 5173 | `/api/v1/private/otel/v1/traces` |
| [Apache SkyWalking](https://skywalking.apache.org/docs/main/latest/en/setup/backend/otlp-trace/) with the OTLP trace handler enabled | 12800 | `/v1/traces` |
