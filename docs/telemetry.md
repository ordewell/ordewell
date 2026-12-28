# OpenTelemetry export

Ordewell can send its own traces, metrics and logs to a receiver on the same
machine, such as OpenLIT, an OpenTelemetry Collector or VictoriaMetrics. It is
off until you turn it on. It sends only to `127.0.0.1`, over OTLP/HTTP with
Protobuf, and the texts of a session stay out unless you switch each kind on.

This is Ordewell's own view of its planner turns, runs and tasks. It does not
turn on any telemetry of the coding agents it runs.

## Turn it on

In the desktop app, open Settings (`⌘,` / `Ctrl+,`), expand **Advanced**, and
under **OpenTelemetry export** tick **Export traces, metrics and logs**. Then
pick a **Preset** or fill in the fields. A field is saved when you press Enter or
leave it, and a change applies at once.

The desktop app is the only place with these controls. What you save there holds
for this machine: the daemon (so the terminal UI and commands too) and the VS
Code extension export with the same settings.

### One endpoint for everything

With OpenLIT, choose the **OpenLIT** preset. It turns on **Traces**, **Metrics**
and **Logs** on the shared endpoint, port `4318`:

```
http://127.0.0.1:4318/v1/traces
http://127.0.0.1:4318/v1/metrics
http://127.0.0.1:4318/v1/logs
```

Publish port 4318 of the OpenLIT container.

To do the same by hand, set **Port** under **Shared endpoint**, turn on each
signal and leave **Use the shared endpoint** ticked.

### A receiver for each signal

For VictoriaMetrics and VictoriaLogs, with VictoriaTraces if you have it, choose
**VictoriaMetrics + VictoriaLogs** or **VictoriaMetrics + VictoriaLogs +
VictoriaTraces**. The ports are the single-node ones:

| Signal | Receiver | Port | Path |
|---|---|---|---|
| Metrics | VictoriaMetrics | `8428` | `/opentelemetry/v1/metrics` |
| Logs | VictoriaLogs | `9428` | `/insert/opentelemetry/v1/logs` |
| Traces (optional) | VictoriaTraces | `10428` | `/insert/opentelemetry/v1/traces` |

### A mix

Each signal can use the shared endpoint or one of its own. To keep traces in
OpenLIT and send the rest to Victoria:

1. Choose the **OpenLIT** preset.
2. Under **Metrics**, untick **Use the shared endpoint**, set **Port** `8428`
   and **Path** `/opentelemetry/v1/metrics`.
3. Under **Logs**, untick it, set **Port** `9428` and **Path**
   `/insert/opentelemetry/v1/logs`.

## Fields

- **Shared endpoint**: **Port**, **Base path**, **Authentication** and **Extra
  headers**. `/v1/traces`, `/v1/metrics` or `/v1/logs` is added to the base path.
- **Traces**, **Metrics**, **Logs**: on or off, then **Use the shared endpoint**.
  A signal of its own has its **Port**, **Path**, **Authentication** and **Extra
  headers**, and never presents what is saved for the shared one.
- A **Path** typed for a signal replaces the whole path, the base path included,
  even on the shared endpoint. Left empty, it is derived. A path starts with `/`
  and has no spaces, `%`, `.` or `..` parts.
- **Authentication**: **None**, **Bearer token**, **Basic (user and password)**
  or **Custom header**. **Extra headers** are up to four more.
- The host is always `127.0.0.1`. The address each signal goes to is shown under
  its fields. `OTEL_*` variables and proxy settings are not read.

## Presets

A preset fills in the fields; you can change them afterwards. It never changes
the main switch or what text is sent. Picking one over endpoints you typed asks
first. The values come from each receiver's documentation; they were not tried
against the running receivers.

"All" is traces, metrics and logs. Where one port is given without a path, the
paths are `/v1/<signal>`.

| Preset | Signals | Where | Authentication and notes |
|---|---|---|---|
| Standard OTLP/HTTP (any OpenTelemetry Collector, Grafana Alloy or compatible receiver) | All | `4318` | Turn on the receiver's OTLP HTTP protocol and route each signal to a pipeline. |
| OpenLIT | All | `4318` | Publish port 4318 of the container. |
| VictoriaMetrics + VictoriaLogs | Metrics, logs | `8428` `/opentelemetry/v1/metrics`; `9428` `/insert/opentelemetry/v1/logs` | Single-node ports. |
| VictoriaMetrics + VictoriaLogs + VictoriaTraces | All | As above; traces `10428` `/insert/opentelemetry/v1/traces` | Single-node ports. |
| Grafana otel-lgtm image | All | `4318` | Publish port 4318 of the container. |
| Tempo + Loki + Prometheus | All | Traces `4318`; logs `3100` `/otlp/v1/logs`; metrics `9090` `/api/v1/otlp/v1/metrics` | Turn on Tempo's OTLP HTTP receiver and `allow_structured_metadata` in Loki; start Prometheus with `--web.enable-otlp-receiver`. |
| Tempo + Loki + Mimir | All | Traces `4318`; logs `3100` `/otlp/v1/logs`; metrics `9009` `/otlp/v1/metrics` | As above for Tempo and Loki. With multi-tenancy on, add an `X-Scope-OrgID` header. |
| Jaeger | Traces | `4318` | Publish port 4318 of the container. |
| Langfuse (self-hosted) | Traces | `3000`, base path `/api/public/otel` | Bearer token (the secret key, `sk-lf-…`); headers `langfuse-project-id` and `x-langfuse-ingestion-version` (set it to `4`). |
| Arize Phoenix | Traces | `6006` | With authentication on, a bearer token holding a Phoenix API key. |
| SigNoz (self-hosted) | All | `4318` | Publish port 4318 of the SigNoz collector. |
| OpenObserve | All | `5080`, base path `/api/default` | Basic: your email and password. For another organization, replace `default`. |
| Uptrace | All | `14318` | Custom header `uptrace-dsn`, holding the project's DSN. |
| Elastic APM Server | All | `8200` | Needs an APM Server that listens without TLS. With a secret token set, a bearer token. |
| MLflow | Traces | `5000` | Header `x-mlflow-experiment-id` with the experiment's ID. The server needs a SQL backend store. |
| .NET Aspire dashboard (standalone) | All | `4318` | Start the container with `-p 4318:18890`. With API key authentication on, a custom header, `x-otlp-api-key`. |
| ClickStack (HyperDX) | All | `4318` | Custom header `authorization`, holding the ingestion API key alone, from Team Settings. |
| GreptimeDB | All | `4000`, base path `/v1/otlp` | Traces need the header `X-Greptime-Pipeline-Name` set to `greptime_trace_v1`. With users set up, basic authentication. |
| Seq | All | `5341`, base path `/ingest/otlp` | With API keys required, a custom header, `X-Seq-ApiKey`. |
| Parseable | All | `8000` | Bearer token (a Parseable API key); a different dataset name in each signal's `X-P-Stream` header. |
| Netdata | All | `4318` | Set `receivers.otlp.protocols.http.enabled` to `true`: the HTTP listener is off by default. |
| Opik (self-hosted) | Traces | `5173`, base path `/api/v1/private/otel` | To choose a project, add a `projectName` header. |
| Laminar (self-hosted) | Traces | `8000` | Bearer token: the project's API key. |
| LangWatch (self-hosted) | Traces | `5560`, base path `/api/otel` | Bearer token: the project's API key. |
| Apache SkyWalking | Traces, logs | `12800` | Add `otlp-traces` and `otlp-logs` to `enabledHandlers` of `receiver-otel`. |

## What text is sent

Without any switch, records carry names, ids, times, outcomes, provider and
model names, the runner account's id when a task uses one, token counts and any
cost the provider reported. **Text to send** adds the texts, one switch each, all
off by default:

| Switch | Adds |
|---|---|
| **Prompts** | What you wrote to the planner, the messages a task's agent was given (slash commands included) and a subagent's brief. |
| **Replies** | What the planner and the agents answered, and a subagent's result. |
| **Thinking** | Their reasoning, where the provider shows it. |
| **Tool arguments** | Each tool's name and what it was called with. |
| **Tool output** | What the tool returned. |
| **File paths** | Leaves paths and file names in the texts above. It sends nothing by itself. |

With **File paths** off, what reads as a path or a file name is replaced by
`[path]`. It errs towards hiding: a URL goes too, and a quoted string with a `/` or
`\` anywhere in it goes whole, even a command or a sentence. In a text that is JSON
as a whole, such as most tool arguments, that holds for each of its strings and
keys. In any other text a `\n` inside quotes counts as a path, and a quote ends at
the end of its line.

What it can miss: outside quotes, a path with spaces is hidden only word by word,
so `Acme Corp/notes` leaves `Acme`. A name with no slash is hidden only from its
extension's word (`Big Plan.docx` leaves `Big`), and not at all without an
extension. And `["src\new"]`, a Windows path written into JSON without doubling
the backslash, is valid JSON with a line break in it.

Credentials Ordewell holds are masked in every text, and so is text that looks
like a credential. Neither is a guarantee: a held value shorter than eight
characters is not masked, and a secret Ordewell does not know can have no
recognisable shape. Turn a text on only for a receiver you would trust with it.

A field longer than 8192 characters is cut and the record is marked
`ordewell.truncated`. Turning a switch off also takes that text out of what is
still waiting to be sent.

## Keys

Tokens, passwords and header values are write-only: the app shows **Saved**, and
offers **Replace** and **Remove**. Renaming or dropping a header removes its saved
value in the same save. A token, user or password that no field uses any more
stays, listed as *not in use*, until you remove it.

They are kept in `~/.ordewell/telemetry-keys.json`, not in the settings file and
not in `.env`, so runners do not inherit them as variables. Ordewell masks them
in runner and script output and blocks them from the planner's web reads and
commands. The file itself is plain text that any process of your user can read,
an agent included (a running task masks only keys saved before it started). On
Windows it has no special permissions. A phone can neither read nor change the
export.

## Test

**Test** sends one made-up record, named `ordewell.test`, for each signal that is
on, to the saved settings. It answers for each:

- **Accepted**: the receiver answered with a 2xx status, and an empty or OTLP
  answer that refused nothing.
- **Accepted, but part was rejected**, **Rejected (HTTP …)**: what it says.
- **Unreachable**: nothing answered on that port, or not in time.
- **Not sent: a value it needs is not saved**: a token, password or header value
  is missing.

**Accepted** does not prove that the receiver stored the record, that you can see
it in a dashboard, or that later records will be taken. An unrelated server that
answers 2xx with no body reads as accepted too. To be sure, look for
`ordewell.test` in the receiver.

After that, the section lists each signal's last error and how many records were
dropped.

## What you get

A span or log record is sent when the thing it describes ends, so what is still
running is not there yet. `service.name` is `ordewell`.

**Traces.** Each planner turn is a trace (`planner_turn`, or `generation` for a
one-shot plan), and each run is another:

```
planner_turn          run
├─ execute_tool       └─ task
├─ subagent              └─ attempt
└─ planner_compaction       └─ runner_turn
                               ├─ execute_tool
                               └─ subagent
```

`usage` spans hold tokens that belong to no open span of the same model.
`usage_limit`, `waiting`, `resume`, `resend`, `wait_cancelled` and `turn_retry`
mark those moments. A failed span has the error status.

Attributes follow the GenAI semantic conventions where they have a name
(`gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.usage.input_tokens`,
`gen_ai.input.messages`, …); the rest start with `ordewell.`, such as
`ordewell.task.id`, `ordewell.attempt` and `ordewell.outcome`.

**Logs.** One record for each span, plus the moments that are no span, such as
`tool_result`, `verdict`, `approval_requested` and `error`. The body is the name,
the severity INFO or ERROR, and the attributes include `trace_id`, `span_id`,
`parent_span_id` and `ordewell.duration_ms`.

**Metrics**, every ten seconds, as cumulative totals:

| Name | What it is |
|---|---|
| `ordewell.events` | How often each name was observed, label `event`. |
| `gen_ai.client.operation.duration` | Seconds, for turns, subagents and tool calls. |
| `ordewell.operation.duration` | Seconds, for runs, tasks, attempts and the rest, label `ordewell.operation`. |
| `gen_ai.client.token.usage` | Tokens, labels `gen_ai.token.type` (`input`, `output`) and `ordewell.aggregate`. |

Labels carry the operation, provider and model, never a session, task, path or
text. A receiver may rename metrics to its own rules.

## Follow a session

A session is many traces. Every span and log record carries its id as
`session.id` (and `gen_ai.conversation.id`), so search by that to see all of it.
Runs also carry `ordewell.run.id`. A run that has nothing at work, waiting for a
usage limit or for you, ends its span; when it goes on, that is a new trace with
the same run id. A wait is a short `waiting` span with `ordewell.wait.reason` and
`ordewell.wait.reset` (`known` or `unknown`), never a span held open.

Spans link to each other across traces. Each link's `ordewell.link` says why:
`previous`, `cause`, `dependency`, `run` or `parent_plan`.

With logs alone, rebuild the tree from `trace_id`, `span_id` and
`parent_span_id`, and follow `ordewell.previous_trace_id`,
`ordewell.cause_trace_id` and, for a delegated task's child plan,
`ordewell.parent_trace_id` and `ordewell.parent_session.id`. Dependencies are in
`ordewell.task.dependencies`.

OpenLIT's chat view shows one trace at a time, so a session appears there turn by
turn and run by run. Use `session.id` to find the rest.

## What depends on the provider

Ordewell exports only what a runner or planner reports. Thinking, streamed
replies, tool calls, subagents, token counts, cost and the model that actually
answered (`gen_ai.response.model`) can be missing. A missing number is left out,
not sent as zero. Reasoning tokens have no number of their own, and for agents
run over ACP their thought tokens are not counted unless the agent includes them
in its output count. To see that a requested model was not applied, compare
`gen_ai.request.model` with `gen_ai.response.model`.

## What can be lost

Nothing is kept on disk to send later.

- While a receiver is down, spans and logs are retried briefly and then dropped,
  and a full queue drops new ones. A request that timed out is not retried.
  Metrics are totals, so a later send includes what an earlier one missed, while
  the process lives.
- When Ordewell exits it gives what is left about two seconds.
- A killed process loses what was waiting. The spans it had open are sent as
  `interrupted` only if that session is opened again and starts work.

## SSH sessions

The export runs where the session runs: `127.0.0.1` is that machine, and the
settings are that machine's. A desktop window on another machine says so next to
the switch. The terminal UI has no controls for it, so set it from a desktop
window connected to the machine. For a receiver on your own computer, forward the
remote port back yourself, with `ssh -R`.

## Turn it off

Untick **Export traces, metrics and logs**. Sending stops at once and what was
waiting is dropped, in other running Ordewell processes of the machine within a
few seconds. Your settings and keys stay saved. **It deletes nothing a receiver
already holds**; delete that in the receiver.
