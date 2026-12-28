---
status: accepted
---

# 0091 — Export run traces only to loopback

## Problem

Users need to inspect run outcomes, retries, and task dependencies in a local
trace viewer. Export must preserve the Node.js 20.3 floor and keep task
content inside Ordewell.

## Decision

**Use a small Protobuf encoder to send opt-in OTLP/HTTP traces to loopback.**

The encoder covers the fields Ordewell sends and adds no runtime package.
Export sends run, task, and attempt IDs, times, status, usage, and links.
Titles, prompts, replies, error text, and workspace paths stay out of the
payload.

The switch, port and path are independent settings, defaulting to off,
`4318` and `/v1/traces`. Turning export off preserves the receiver settings.
The sender fixes the host to `127.0.0.1` and attempts delivery after the run ends.

Each span carries the session ID. Only the base agent name is exported,
so signing in to another account does not disclose its name. Links live in
memory for one run. Tasks link to dependencies, retries to the previous
attempt and child runs to their parent task. Saving no trace references
keeps delivery failures independent of session saves.

## Considered options

- **OpenTelemetry JavaScript SDK 1.x.** This series is unmaintained.
- **OpenTelemetry JavaScript SDK 2.x.** Its Node.js 20 minimum is 20.6.
  [SDK 2.0 release notes](https://opentelemetry.io/blog/2025/otel-js-sdk-2-0/)
- **OTLP/HTTP JSON.** Some receivers accept only Protobuf, including
  [Elastic APM Server](https://www.elastic.co/docs/solutions/observability/apm/opentelemetry-intake-api).

## History

- 2026-12-28 — accepted.
