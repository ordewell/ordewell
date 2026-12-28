import { setTimeout as wait } from 'node:timers/promises';
import {
  TELEMETRY_CONTENT, TELEMETRY_SIGNALS, validateTelemetrySecrets, validateTelemetrySettings,
  type TelemetryContent, type TelemetrySecrets, type TelemetrySettings, type TelemetrySignal, type TelemetryStatus, type TelemetryTestResults,
} from './contract';
import { Chain, type Policy, type TelemetryContext, type TelemetryEvent } from './chain';
import { flushLinks } from './links';
import { openChannel, SHUTDOWN_MS, type Channel } from './sender';
import { TextPool } from './text';

export type { AttemptStep, TelemetryContext, TelemetryEvent } from './chain';

/**
 * Ordewell's own traces, metrics and logs, sent to receivers on 127.0.0.1.
 *
 * One per process: a host calls {@link configure} with what its user saved,
 * again on each change, and {@link shutdown} before it exits. Until then, and
 * with every signal off, {@link observe} returns at once: nothing is loaded,
 * read, kept or sent. No provider is registered with the OpenTelemetry API, so
 * another library's instrumentation neither reaches this nor is reached by it.
 */

/** Sessions held at once, closed ones included, whose last usage can still come; past this the one longest without an event is ended. */
const MAX_CHAINS = 64;

const noContent: TelemetrySettings['content'] = { prompts: false, replies: false, thinking: false, toolArguments: false, toolOutput: false, filePaths: false };
const emptyStatus = (): TelemetryStatus => ({ traces: { dropped: 0 }, metrics: { dropped: 0 }, logs: { dropped: 0 } });

const channels = new Map<TelemetrySignal, { identity: string; channel: Channel }>();
const chains = new Map<string, Chain>();
const policy: Policy = { content: noContent, secrets: [], pool: new TextPool(), parents: new Map() };
let health = emptyStatus();

function stop() {
  for (const { channel } of channels.values()) channel.cancel();
  channels.clear();
  forget();
}

function forget() {
  chains.clear();
  policy.parents.clear();
  policy.content = noContent;
  policy.secrets = [];
  policy.pool = new TextPool();
}

/**
 * Puts settings in force, at any time and as often as they change. A signal
 * turned off, or sent elsewhere, stops at once and loses what was waiting; text
 * a content switch no longer allows is taken out of what is open, waiting or on
 * its way. A signal nothing changed for keeps its queue and status.
 *
 * Settings that are not valid turn everything off, then throw: what a user
 * meant to stop must not go on because of a typing error.
 */
export function configure(settings: TelemetrySettings, secrets: TelemetrySecrets): void {
  let config: TelemetrySettings;
  let values: TelemetrySecrets;
  try {
    config = validateTelemetrySettings(settings);
    values = validateTelemetrySecrets(secrets);
  } catch (err: unknown) {
    stop();
    health = emptyStatus();
    throw err;
  }
  for (const key of TELEMETRY_SIGNALS) {
    const next = config.enabled && config[key].enabled ? openChannel(key, config, values) : undefined;
    const current = channels.get(key);
    if (current && current.identity === next?.identity) continue;
    current?.channel.cancel();
    channels.delete(key);
    health[key] = { dropped: 0 };
    if (next) channels.set(key, { identity: next.identity, channel: next.open(health[key]) });
  }
  if (!channels.size) return forget();

  const off = new Set<TelemetryContent>(TELEMETRY_CONTENT.filter(key => policy.content[key] && !config.content[key]));
  policy.content = config.content;
  policy.secrets = Object.values(values).flatMap(({ token, user, password, headers }) =>
    [token, password, user && password && Buffer.from(user + ':' + password).toString('base64'), ...Object.values(headers ?? {})].filter(v => !!v) as string[]);
  if (off.size) {
    for (const chain of chains.values()) chain.revoke(off);
    for (const { channel } of channels.values()) channel.revoke(off);
  }
}

/**
 * Tells of one event of a session. It never throws and there is nothing to
 * await. `context` is read only when something is on.
 */
export function observe(session: string | (() => string), event: TelemetryEvent, context?: () => TelemetryContext): void {
  if (!channels.size) return;
  try {
    const id = typeof session === 'string' ? session : session();
    if (!id || id.length > 256) return;
    let chain = chains.get(id);
    if (event.type === 'session_closed' && !chain) return;
    chain ??= new Chain(id, policy, p => { for (const { channel } of channels.values()) channel.push(p); });
    // Back in at the end: the first is then the one longest without an event.
    chains.delete(id);
    chains.set(id, chain);
    if (chains.size > MAX_CHAINS) {
      const [quiet, oldest] = chains.entries().next().value!;
      oldest.close();
      chains.delete(quiet);
    }
    chain.observe(event, context?.() ?? {});
  } catch { /* A fault in here must never reach the session. */ }
}

/** Sends one made-up record for each of `signals` that is on, and says how each was answered. */
export async function testSend(signals: readonly TelemetrySignal[] = TELEMETRY_SIGNALS): Promise<TelemetryTestResults> {
  const tried = [...channels].filter(([key]) => signals.includes(key));
  return Object.fromEntries(await Promise.all(tried.map(async ([key, { channel }]) => [key, await channel.probe()] as const)));
}

export function status(): TelemetryStatus {
  return structuredClone(health);
}

/**
 * Ends every open span, sends what is left for at most about two seconds, and
 * turns everything off. A host awaits it before `process.exit`.
 */
export async function shutdown(): Promise<void> {
  for (const chain of chains.values()) chain.close();
  const closing = [...channels.values()].map(({ channel }) => channel.shutdown());
  channels.clear();
  forget();
  const late = new AbortController();
  // Each channel keeps to its own deadline; a link is a small file, on a disk that can hang.
  await Promise.race([Promise.allSettled([...closing, flushLinks()]), wait(SHUTDOWN_MS + 200, undefined, { signal: late.signal })]);
  late.abort();
}
