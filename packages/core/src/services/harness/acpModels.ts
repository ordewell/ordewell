import { rm } from 'fs/promises';
import type { DiscoveredModel } from '../../models/Task';
import type { AcpSignInCheck, RunnerEnv } from '../../plugins/types';
import { openAppServer } from './appServerModels';
import { currentValue, findOption, optionValues } from './acpOptions';
import { ACP_INITIALIZE_PARAMS, isAuthRequired, newSessionResponseSchema, parseAcp, type AcpSessionState } from './acpSchema';
import { METHOD_NOT_FOUND } from './jsonRpc';
import { settleWithin } from './settleWithin';
import { scratchDir } from '../../utils/privateTempDir';

const DEFAULT_TIMEOUT_MS = 20_000;

function titleCase(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/**
 * The models a new session offers, from its model option or, failing that, the
 * older `models` list. The effort option describes the model the session is on
 * and no other, so only that model carries its values as variants: naming them
 * on a model the agent never said accepts them would offer a choice that may
 * fail at spawn. Empty when the session offers no model choice.
 */
export function modelsFromSession(state: AcpSessionState): DiscoveredModel[] {
  const options = state.configOptions ?? [];
  const model = findOption(options, 'model');
  if (model) {
    const effort = findOption(options, 'effort');
    const variants = effort ? optionValues(effort).map(({ value }) => ({ id: value, label: titleCase(value) })) : [];
    const current = currentValue(model);
    return optionValues(model).map(({ value, name }) => ({
      modelId: value,
      modelLabel: name || value,
      variants: value === current ? variants : [],
    }));
  }
  return (state.models?.availableModels ?? []).map((m) => ({ modelId: m.modelId, modelLabel: m.name || m.modelId, variants: [] }));
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * The models an agent names in `initialize`'s `_meta.modelState`, each with
 * the efforts its own `_meta.reasoningEfforts` lists (Grok Build 1.0.98, which
 * names them there before any session, signed in or not). Read only once a
 * session opened that offers no model option, so a signed-out agent lists none.
 */
export function modelsFromInitialize(initialized: unknown): DiscoveredModel[] {
  const available = record(record(record(initialized)?._meta)?.modelState)?.availableModels;
  if (!Array.isArray(available)) return [];
  return available.flatMap((entry: unknown) => {
    const model = record(entry);
    const id = model?.modelId;
    if (typeof id !== 'string' || !id) return [];
    const meta = record(model?._meta);
    const efforts = Array.isArray(meta?.reasoningEfforts) ? meta.reasoningEfforts : [];
    const variants = efforts.flatMap((effort: unknown) => {
      const value = record(effort)?.value;
      return typeof value === 'string' && value ? [{ id: value, label: titleCase(value) }] : [];
    });
    const window = meta?.totalContextTokens;
    return [{
      modelId: id,
      modelLabel: typeof model?.name === 'string' && model.name ? model.name : id,
      variants,
      ...(typeof window === 'number' && window > 0 ? { contextWindow: window } : {}),
    }];
  });
}

export interface AcpModelsOptions {
  /** How long the whole handshake gets before the call answers `null`. */
  timeout?: number;
  signal?: AbortSignal;
  /** The environment the agent is launched with, which can name its account and home. */
  env?: RunnerEnv;
  /** The workspace's own variables, and an account's, over `env`: inherited as a workspace's are, so a key it sets on purpose reaches the probe as it reaches a task (ADR-0016). */
  workspace?: Readonly<Record<string, string>>;
  /** What the agent is handed on purpose over `env` (its credential hook's key), never taken away as an inherited saved key is. */
  grant?: Readonly<Record<string, string>>;
  /**
   * What the agent says, refusing `session/new`, when it is signed out in
   * words of its own rather than ACP's auth-required error (its manifest's
   * `auth.signedOut`: goose with no provider configured).
   */
  signedOut?: RegExp;
  /** What the agent says, refusing `session/new`, when its account does not run the model it was started on: never a missing sign-in (#940). */
  modelRefused?: RegExp;
  /** Asked after `initialize`: where it says signed out, the answer is `'signed-out'` and no session is opened. */
  signInCheck?: AcpSignInCheck;
}

/**
 * An ACP agent's answer when asked for its models: what its session offers;
 * `'signed-out'` when it refused to open one until signed in, which is the
 * reason a surface gives for an empty list; `'model-refused'` when it refused
 * the model it was started on (`modelRefused`); null on any other failure.
 */
export type AcpModelsAnswer = DiscoveredModel[] | 'signed-out' | 'model-refused' | null;

/**
 * What an ACP agent offers for a model: spawn it, `initialize`, then
 * `session/new` in an empty scratch directory with no MCP servers, and read
 * the session's options. No prompt is sent, so nothing is billed and nothing
 * is written to a workspace. Anything but a list lets the caller fall back to
 * the manifest's other discovery; the process group is always taken down.
 */
export async function discoverAcpModels(command: string, args: string[], options: AcpModelsOptions = {}): Promise<AcpModelsAnswer> {
  if (options.signal?.aborted) return null;
  let scratch: string;
  try {
    scratch = scratchDir('acp-models');
  } catch {
    return null;
  }
  if (options.signal?.aborted) { await rm(scratch, { recursive: true, force: true }); return null; }
  const env = options.env;
  const agent = await openAppServer(command, args, {
    cwd: scratch,
    // The agent may ask the client for something; discovery grants nothing.
    onMessage: (message) => {
      if (message.method && message.id !== undefined) agent?.rpc.respondError(message.id, METHOD_NOT_FOUND, `Method not found: ${message.method}`);
    },
    ...(env ? { host: env } : {}),
    ...(options.workspace ? { workspace: options.workspace } : {}),
    ...(options.grant ? { grant: options.grant } : {}),
  });
  const cancel = () => agent?.dispose();
  options.signal?.addEventListener('abort', cancel, { once: true });
  if (options.signal?.aborted) cancel();
  try {
    if (!agent || options.signal?.aborted) return null;
    const asked = (async (): Promise<AcpModelsAnswer> => {
      const initialized = await agent.rpc.call('initialize', { ...ACP_INITIALIZE_PARAMS });
      if (!initialized.ok) return null;
      if (options.signInCheck) {
        const checked = await agent.rpc.call(options.signInCheck.method, {});
        if (checked.ok && options.signInCheck.signedOut(checked.result, env ?? process.env)) return 'signed-out';
      }
      const session = await agent.rpc.call('session/new', { cwd: scratch, mcpServers: [] });
      if (!session.ok) {
        const said = [session.message, session.details].filter(Boolean).join('\n');
        if (isAuthRequired(session) || options.signedOut?.test(said)) return 'signed-out';
        return options.modelRefused?.test(said) ? 'model-refused' : null;
      }
      const parsed = parseAcp(newSessionResponseSchema, session.result);
      if (!parsed.ok) return null;
      const offered = modelsFromSession(parsed.value);
      return offered.length > 0 ? offered : modelsFromInitialize(initialized.result);
    })();
    return await settleWithin(asked, {
      timeoutMs: options.timeout ?? DEFAULT_TIMEOUT_MS,
      onTimeout: () => null,
      ended: agent.gone,
      onEnded: () => null,
    });
  } finally {
    options.signal?.removeEventListener('abort', cancel);
    agent?.dispose();
    // Windows refuses to remove a directory a process still has as its cwd,
    // and the agent just killed lets go of it only once it has exited: the
    // retries outwait that rather than leave the directory behind.
    await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
  }
}
