import { OTLP_TARGETS, parseOtlp, serializeOtlp } from '@ordewell/core/plan-utils';
import type { ApiClient } from '../apiClient';
import { positionals } from '../utils';
import { connect, fail, persistEnv } from './shared';

export const tracesUsage = 'Usage: ordewell traces [off|<target id>|<json>]';

export async function handleTraces(subArgs: string[], injectedApi?: ApiClient): Promise<void> {
  const [wanted] = positionals(subArgs);
  const endpoint = parseOtlp(wanted === 'off' ? '' : wanted ?? '');
  if (typeof endpoint === 'string') fail(endpoint, tracesUsage);

  const api = await connect(subArgs, injectedApi);
  const raw = wanted === undefined
    ? (await api.getSettings()).otlp ?? ''
    : serializeOtlp(endpoint);
  if (wanted !== undefined) await persistEnv(api, { ORDEWELL_OTLP: raw });

  const current = parseOtlp(raw);
  if (!current || typeof current === 'string') {
    console.log('Trace export: Off');
    return;
  }
  const name = OTLP_TARGETS.find((target) => target.id === raw)?.name ?? 'Custom';
  console.log(`Trace export: ${name} (http://127.0.0.1:${current.port}${current.path})`);
}
