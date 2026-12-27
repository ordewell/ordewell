import {
  TELEMETRY_SIGNALS, validateTelemetrySecrets, validateTelemetrySettings,
  type TelemetryResult, type TelemetrySecrets, type TelemetrySettings, type TelemetrySignal, type TelemetryStatus,
} from './contract';
import { Chain, type TelemetryContext, type TelemetryEvent } from './chain';
import { Channel } from './sender';
import { flushLinks } from './links';

function emptyStatus(): TelemetryStatus {
  return { traces: { dropped: 0 }, logs: { dropped: 0 }, metrics: { dropped: 0 } };
}

const channels = new Map<TelemetrySignal, Channel>();
const chains = new Map<string, Chain>();
let health = emptyStatus();

export function configure(settings: TelemetrySettings, secrets: TelemetrySecrets) {
  chains.clear();
  for (const channel of channels.values()) channel.cancel();
  channels.clear();
  health = emptyStatus();
  const config = validateTelemetrySettings(settings);
  if (config.enabled && TELEMETRY_SIGNALS.some(s => config[s].enabled)) {
    const values = validateTelemetrySecrets(secrets);
    for (const key of TELEMETRY_SIGNALS) {
      if (config[key].enabled) channels.set(key, new Channel(key, config, values, health[key]));
    }
  }
}

export function status(): TelemetryStatus {
  return structuredClone(health);
}

export function observe(session: string | (() => string), event: TelemetryEvent, context?: () => TelemetryContext) {
  if (!channels.size) return;
  try {
    const id = typeof session === 'string' ? session : session();
    if (!id || id.length > 256) return;
    let chain = chains.get(id);
    if (!chain) {
      chain = new Chain(id, p => { for (const channel of channels.values()) channel.push(p); });
      chains.set(id, chain);
    }
    chain.observe(event, context?.() ?? {});
  } catch { /* Diagnostics must never interrupt the session. */ }
}

export async function testSend(signals: readonly TelemetrySignal[] = TELEMETRY_SIGNALS) {
  const results: Partial<Record<TelemetrySignal, TelemetryResult>> = {};
  await Promise.all([...channels].map(async ([key, channel]) => {
    if (signals.includes(key)) results[key] = await channel.probe();
  }));
  return results;
}

export async function shutdown() {
  for (const chain of chains.values()) chain.close();
  chains.clear();
  const pending = [...channels.values()].map(channel => channel.shutdown());
  channels.clear();
  let timer: NodeJS.Timeout | undefined;
  await Promise.allSettled([...pending, Promise.race([flushLinks(), new Promise<void>(resolve => { timer = setTimeout(resolve, 1800); })])]);
  clearTimeout(timer);
}
