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
when available. Links connect runs, task dependencies, retries, and child
runs to their parent tasks where trace references are available.

Ordewell never includes task titles, prompts, replies, error text, or file
and workspace paths in the trace payload.

## Turn it on

- **Desktop.** In run settings, set **Send traces to** to **Standard OTLP/HTTP**
  for port `4318` and path `/v1/traces`. For another endpoint, edit
  **Port** or **Path** after that. The setting then shows **Custom**.
- **CLI.** Run `ordewell traces` to see the current setting,
  `ordewell traces otlp` for the standard endpoint, or `ordewell traces off`
  to disable export. Pass a JSON object as one argument for a custom endpoint.
  In the TUI, `/settings` has the same choices as the desktop app.
- **VS Code.** Use the same controls in the Settings panel, or set
  `ordewell.otlp.target` in your user settings to `off`, `otlp`, or `custom`.
  With `custom`, set `ordewell.otlp.traces.port` and
  `ordewell.otlp.traces.path`.

For example, to send to a local Phoenix receiver, use the command for your shell.

POSIX shells

```sh
ordewell traces '{"traces":{"port":6006,"path":"/v1/traces"}}'
```

PowerShell 7.3 or later with its default native argument handling

```powershell
ordewell traces '{"traces":{"port":6006,"path":"/v1/traces"}}'
```

Windows PowerShell or a Windows npm installation

```powershell
cmd.exe --% /c ordewell traces "{\"traces\":{\"port\":6006,\"path\":\"/v1/traces\"}}"
```

Windows Command Prompt (cmd)

```cmd
ordewell traces "{\"traces\":{\"port\":6006,\"path\":\"/v1/traces\"}}"
```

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
