---
status: accepted
amends: ["0070"]
---

# 0089 — A provider with no model list is never asked for one, and suggests models from models.dev

## Problem

Zhipu, Qwen, Hunyuan, Doubao, Baichuan, Yi and Perplexity have no list-models
endpoint. Ordewell asked each one anyway, got a 404, and showed "Couldn't load
models" with a Retry that could never succeed, on a provider that had answered
nothing wrong ([#481](https://github.com/ordewell/ordewell/issues/481),
[#482](https://github.com/ordewell/ordewell/issues/482)).

## Decision

**A provider whose API has no model list is never asked for one, and where
models.dev describes it, it offers that catalog's tool-capable chat models as
labelled suggestions; where it does not, it has no list, which is a plain fact
and not a failure.**

Whether a vendor lists models (`listing`) and whether it has a built-in runner
(`builtInRunner`) are two registrations, so Hunyuan, Baichuan and Yi keep a
runner that lists nothing. Such a runner's empty list is the reason `no-list`,
which is not `no-models`: it never blocks a pick, offers no Refresh or Retry,
and is worded "<Provider> has no model list." wherever a surface words it,
including a key-route agent (Kimi Code, Qwen Code) handed such a vendor's key,
where the vendor, not the agent, is named. The runner still accepts a model
id the plan names.

Suggestions come from models.dev's daily cache where it holds the provider,
else the bundled snapshot, one per canonical id, only for models that state
they take tools and read and write text. They are marked `suggested`. A
provider that does list its models keeps that listing as the only truth: a
failed fetch is never answered from models.dev, because a 404 can be a wrong
key or URL.

## Considered options

- **Ask anyway and hide the 404.** Rejected: a request that can never succeed
  still costs a round trip on every refresh, and its answer is known in advance.
- **Keep a hand-written list per provider.** Rejected: it goes stale, and no
  one owns it. models.dev already does that work.
- **Fall back to models.dev for every provider whose list fails.** Rejected: it
  would hide a wrong key or base URL behind a plausible list.
- **Drop the runner of a provider with no list.** Rejected: its key still
  serves tasks on a model the plan names.

## Consequences

- Hunyuan, Baichuan and Yi list no model until a user can name one by typing
  its id (#483).
- A provider that gains a list endpoint needs a `listing` record and no other
  change.

## History

- 2026-12-18 — accepted.
