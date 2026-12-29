import { rm } from 'fs/promises';
import type { DiscoveredModel } from '../../models/Task';
import type { RunnerAccountModels, RunnerEnv } from '../../plugins/types';
import { scratchDir } from '../../utils/privateTempDir';
import { openAppServer } from './appServerModels';
import { settleWithin } from './settleWithin';

/** A start's own wait, which this takes the place of. */
const DEFAULT_TIMEOUT_MS = 20_000;

export type AccountModelsAnswer = DiscoveredModel[] | 'no-answer' | 'silent' | null;

export interface AccountModelsOptions {
  timeout?: number;
  signal?: AbortSignal;
  env?: RunnerEnv;
  workspace?: Readonly<Record<string, string>>;
  grant?: Readonly<Record<string, string>>;
}

/**
 * What an agent's own server says its account runs ({@link RunnerAccountModels}):
 * one process, one request, no session and no prompt. Null on any failure or
 * any answer it cannot read, signed out included, so the caller asks by
 * starts; `'no-answer'` when it could not reach its vendor, as its starts
 * would only repeat; `'silent'` when nothing it could read came in time, which
 * a hung agent and a server that changed its protocol look alike in.
 */
export async function askAccountModels(command: string, ask: RunnerAccountModels, options: AccountModelsOptions = {}): Promise<AccountModelsAnswer> {
  if (options.signal?.aborted) return null;
  let scratch: string;
  try {
    scratch = scratchDir('account-models');
  } catch {
    return null;
  }
  const { env, workspace, grant } = options;
  const server = await openAppServer(command, ask.args, {
    cwd: scratch,
    framing: 'headers',
    ...(env ? { host: env } : {}),
    ...(workspace ? { workspace } : {}),
    ...(grant ? { grant } : {}),
  });
  const cancel = () => server?.dispose();
  options.signal?.addEventListener('abort', cancel, { once: true });
  if (options.signal?.aborted) cancel();
  try {
    if (!server || options.signal?.aborted) return null;
    return await settleWithin<AccountModelsAnswer>(server.rpc.call(ask.method, {}).then((answer) => (answer.ok ? ask.read(answer.result) : ask.unreached.test(answer.message ?? '') ? 'no-answer' : null)), {
      timeoutMs: options.timeout ?? DEFAULT_TIMEOUT_MS,
      onTimeout: () => 'silent',
      ended: server.gone,
      onEnded: () => null,
    });
  } finally {
    options.signal?.removeEventListener('abort', cancel);
    server?.dispose();
    // As in `discoverAcpModels`: Windows holds the directory until the process has exited.
    await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
  }
}
