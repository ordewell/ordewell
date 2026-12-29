import { parseArgs } from 'node:util';
import { traceEnv, traceSettings } from '@ordewell/core/plan-utils';
import type { ApiClient } from '../apiClient';
import { connect, fail, persistEnv } from './shared';

export const tracesUsage = 'Usage: ordewell traces [on|off] [--port 6006] [--path /v1/traces]';

export async function handleTraces(subArgs: string[], injectedApi?: ApiClient): Promise<void> {
  const args = () => parseArgs({
    args: subArgs, allowPositionals: true,
    options: { port: { type: 'string' }, path: { type: 'string' }, workspace: { type: 'string' } },
  });
  let parsed: ReturnType<typeof args>;
  try { parsed = args(); } catch { fail(tracesUsage); }
  const { values: { port, path, workspace }, positionals: [mode, extra] } = parsed;
  if (extra !== undefined || (mode !== undefined && mode !== 'on' && mode !== 'off')) fail(tracesUsage);
  const next = traceSettings(mode === 'on', port ? Number(port) : undefined, path);
  if (typeof next === 'string') fail(next, tracesUsage);

  // Here --port belongs to the receiver. The daemon uses its usual environment or default.
  const api = await connect(workspace ? ['--workspace', workspace] : [], injectedApi);
  const current = (await api.getSettings()).traces;
  if (!current) fail('This daemon does not support run traces.');
  const change = {
    ...(mode !== undefined && { enabled: next.enabled }),
    ...(port !== undefined && { port: next.port }),
    ...(path !== undefined && { path: next.path }),
  };
  if (Object.keys(change).length) await persistEnv(api, traceEnv(change));
  const settings = { ...current, ...change };
  console.log(`Trace export: ${settings.enabled ? 'On' : 'Off'} (http://127.0.0.1:${settings.port}${settings.path})`);
}
