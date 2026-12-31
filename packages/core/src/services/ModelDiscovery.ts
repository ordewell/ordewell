import { discoveryExec } from './discoveryExec';
import * as fsSync from 'fs';
import { DiscoveredModel } from '../models/Task';
import type { RunnerRegistry } from '../plugins/RunnerRegistry';
import { inProcessProvider, runnerCommand, type RunnerManifest, type DiscoveryCommand, type ApiDiscoveryConfig, type ApiAuthMethod, type ModelDiscoveryParser, type RunnerEnv, type RunnerSettingsFiles, type AcpSignInCheck, type RunnerKeyCatalogFailure } from '../plugins/types';
import { augmentedPath } from '../utils/shellPath';
import { childEnv } from './harness/childEnv';
import { expandRunnerHome } from '../utils/runnerHome';
import { withoutBom } from '../utils/byteOrderMark';
import { sharedProviderCredentials, withHostCredentials } from './hostCredentials';
import { discoverAppServerModels, type AppServerModel } from './harness/appServerModels';
import { askAccountModels, type AccountModelsAnswer } from './harness/accountModels';
import { discoverAcpModels, type AcpModelsAnswer } from './harness/acpModels';
import { discoverProviderModels } from './harness/ordewell/models';
import { hasModelList, vendorConfiguredIn } from './apiProviders';
import { providerRunnerUnconfigured, runnerHasNoModelList } from './providerRunners';
import { recordRunnerAuth, runnerAuthClock, runnerSignIn, signedOutAuth } from './runnerAuth';
import { withAccountEnv } from './RunnerAccounts';
import { RunnerCredentialRefusal } from './signInHint';
import { privateTempDir, type PrivateTempDir } from '../utils/privateTempDir';
import { keyCatalogFailed, signInListed } from './harness/acpKeyRoute';

export type { AppServerModel } from './harness/appServerModels';


/**
 * Injectable command runner. Defaults to the real `child_process` exec wrapper;
 * tests pass a fake so discovery never spawns a process.
 */
export type ExecImpl = (
  command: string,
  options?: { timeout?: number; env?: RunnerEnv; workspace?: WorkspaceLayer; signal?: AbortSignal }
) => Promise<{ stdout: string }>;

/** The workspace's own variables, and an account's, over `env`: inherited as a workspace's are, so a key it sets on purpose reaches the probe as it reaches a task (ADR-0016). */
export type WorkspaceLayer = Readonly<Record<string, string>>;

// Discovery must find `claude`/`opencode` wherever the user installed them,
// even when the host process (GUI-launched VS Code, service-launched web
// server) inherits a minimal PATH — hence the augmented PATH.
// No console window on Windows: a GUI host (the desktop app's daemon) would
// otherwise flash one for every probe. Exported for its test.
export const defaultExec: ExecImpl = async (command, options) => {
  const PATH = await augmentedPath();
  // `opencode models --verbose` (v1) and `opencode api model.list` (v2) emit a
  // JSON block per model and grow with every provider the user enables
  // (~0.5MB with three providers today);
  // node's default 1MB maxBuffer would kill the child mid-stream and silently
  // degrade discovery to the variant-less plain parser.
  const { stdout } = await discoveryExec(command, { timeout: options?.timeout, maxBuffer: 32 * 1024 * 1024, signal: options?.signal, env: childEnv('discovery probe', { host: options?.env ?? process.env, workspace: options?.workspace, path: PATH }) });
  return { stdout: String(stdout) };
};

/**
 * Injectable app-server JSON-RPC client: ask the runner's `app-server` for its
 * `model/list` and return the raw entries. Returns null on any failure (spawn
 * error, timeout, malformed response) so discovery falls through to the
 * on-disk cache file. Tests inject a fake so discovery never spawns a real
 * app-server.
 */
export type AppServerClientImpl = (
  command: string,
  args: string[],
  options?: { timeout?: number; env?: RunnerEnv; workspace?: WorkspaceLayer; signal?: AbortSignal }
) => Promise<AppServerModel[] | null>;

/** Exported for its test: the real client is the one place that spawns an app-server. */
export const defaultAppServerClient: AppServerClientImpl = (command, args, options) =>
  discoverAppServerModels(command, args, { timeout: options?.timeout, env: options?.env, signal: options?.signal, ...(options?.workspace ? { workspace: options.workspace } : {}) });

/**
 * Injectable ACP client: start the agent, open a session and return what it
 * offers. `'signed-out'` when the agent would open none until signed in,
 * `'model-refused'` when it refused the model it was started on, null on any
 * other failure (spawn error, timeout, malformed answer); either way
 * discovery falls through to the manifest's other methods. An empty list means
 * the agent answered and offered no model choice.
 */
export type AcpClientImpl = (
  command: string,
  args: string[],
  options?: { timeout?: number; env?: RunnerEnv; workspace?: WorkspaceLayer; grant?: Readonly<Record<string, string>>; signal?: AbortSignal; signedOut?: RegExp; modelRefused?: RegExp; signInCheck?: AcpSignInCheck }
) => Promise<AcpModelsAnswer>;

/** Injectable ask of an agent's own server for the models its account runs (`acp.accountModels`). */
export type AccountClientImpl = typeof askAccountModels;

export const defaultAcpClient: AcpClientImpl = (command, args, options) =>
  discoverAcpModels(command, args, {
    timeout: options?.timeout, env: options?.env, signal: options?.signal,
    ...(options?.workspace ? { workspace: options.workspace } : {}),
    ...(options?.grant ? { grant: options.grant } : {}),
    ...(options?.signedOut ? { signedOut: options.signedOut } : {}),
    ...(options?.modelRefused ? { modelRefused: options.modelRefused } : {}),
    ...(options?.signInCheck ? { signInCheck: options.signInCheck } : {}),
  });

/**
 * Why a runner's last discovery listed nothing (ADR-0060, R9; #46 F6), or
 * `pending` while it is still being asked. `signed-out` and `no-credential`
 * are blockers: the agent refused, or its credential hook found no key to
 * start it with, and a refresh alone cannot fill the list. `no-choice` is an
 * agent that answered with no model to choose, so a planner on it runs on the
 * agent's own default model. `no-answer` is an ask that got nothing back (a
 * timeout, a failed start, a fallback-only answer), which says nothing about
 * the sign-in. `no-models` is a discovery that finished and listed nothing,
 * from a runner with no default of its own to run on.
 */
export type UnlistedReason = 'pending' | 'signed-out' | 'no-credential' | 'no-choice' | 'no-answer' | 'no-models' | 'no-list';

/**
 * Why a runner's planner has no model to choose, with the route's own refusal
 * where it is for want of a credential, and the vendor whose catalog failed
 * where that, not the agent, gave no answer.
 */
export interface PlannerUnlisted {
  why: Exclude<UnlistedReason, 'pending'>;
  refused?: string;
  catalog?: RunnerKeyCatalogFailure;
  /** The vendor whose API has no model list, for `no-list` on a key route: the key's vendor, not the agent, is what lists none. */
  vendor?: string;
}

/** What one ACP ask said, before the manifest's other methods answer. */
type AcpOutcome =
  | { kind: 'signed-in' | 'signed-out' | 'no-choice' }
  | { kind: 'no-answer'; catalog?: RunnerKeyCatalogFailure }
  | { kind: 'no-credential'; refused: string | null };

/**
 * The environment an ACP agent is asked under: the runner's, then what its
 * profile starts it with; and apart, as a task's start hands it, the key its
 * credential hook reads for this one start (ADR-0060, R9), which is often the
 * very key no child inherits (#511). A refusal when the hook finds no key, so
 * nothing is spawned, carrying the hook's own words only when it refused in
 * the shared type: any other throw could quote what it read. The files the
 * key goes with are written to a private directory of the ask's own, which
 * `release` removes once the ask is done.
 */
type AcpDiscovery = NonNullable<RunnerManifest['modelDiscovery']['acp']>;

type AcpStarted = { env: RunnerEnv; grant?: Readonly<Record<string, string>>; release(): void };

async function acpStartEnv(acp: AcpDiscovery, env: RunnerEnv): Promise<AcpStarted | { refused: string | null }> {
  const started = { ...env, ...acp.env };
  if (!acp.credentials) return { env: started, release: () => {} };
  let dir: PrivateTempDir | null = null;
  const release = () => {
    dir?.remove();
    dir = null;
  };
  try {
    // The hook reads the variables the agent would have without the profile's, as at a task's start.
    const credential = await acp.credentials({ env, files: () => (dir ??= privateTempDir('acp')) });
    return credential ? { env: started, grant: credential, release } : { env: started, release };
  } catch (err) {
    release();
    return { refused: err instanceof RunnerCredentialRefusal ? err.message : null };
  }
}

const grantOf = (started: { grant?: Readonly<Record<string, string>> }) => (started.grant ? { grant: started.grant } : {});

/**
 * The workspace's variables as a probe's own layer, those still what `env`
 * holds: what a profile or a key route sets over one stays theirs.
 */
function layer(workspaceVars: WorkspaceLayer, env: RunnerEnv): { workspace?: WorkspaceLayer } {
  const kept = Object.fromEntries(Object.entries(workspaceVars).filter(([name, value]) => env[name] === value));
  return Object.keys(kept).length > 0 ? { workspace: kept } : {};
}

/** The words the agent refuses a session with while signed out, where its manifest names its own (goose with no provider). */
function signedOutWords(manifest: RunnerManifest): { signedOut?: RegExp } {
  return manifest.auth?.signedOut ? { signedOut: manifest.auth.signedOut } : {};
}

function effortVariant(effort: string): { id: string; label: string } {
  return { id: effort, label: effort.charAt(0).toUpperCase() + effort.slice(1) };
}

/** Map app-server `model/list` entries to DiscoveredModels, dropping hidden ones. */
export function parseAppServerModels(raw: AppServerModel[]): DiscoveredModel[] {
  return raw
    .filter((m) => m.id && !m.hidden)
    .map((m) => ({
      modelId: m.id,
      modelLabel: m.displayName || m.id,
      runnerProvider: 'openai',
      variants: (m.supportedReasoningEfforts ?? []).map((e) => effortVariant(e.reasoningEffort)),
    }));
}

/**
 * Parse the runner's own on-disk catalog cache (Codex `models_cache.json`).
 * Same catalog as `model/list` but in the cache file's snake_case shape, with
 * `visibility: "hide"` in place of the protocol's `hidden` flag.
 */
export function parseCodexModelsCache(content: string): DiscoveredModel[] {
  try {
    const data = JSON.parse(content) as {
      models?: Array<{
        slug?: string;
        display_name?: string;
        visibility?: string;
        supported_reasoning_levels?: { effort: string; description?: string }[];
      }>;
    };
    if (!Array.isArray(data.models)) return [];
    return data.models
      .filter((m) => m.slug && m.visibility !== 'hide')
      .map((m) => ({
        modelId: m.slug!,
        modelLabel: m.display_name || m.slug!,
        runnerProvider: 'openai',
        variants: (m.supported_reasoning_levels ?? []).map((l) => effortVariant(l.effort)),
      }));
  } catch {
    return [];
  }
}

/**
 * How long a degraded runner discovery (a manifest fallback list, or an empty
 * one because the CLI failed) is remembered before the next lookup re-runs it.
 * The failure that goes stale while a host runs is a cold or misconfigured CLI;
 * without this, every planner switch and every runner-list refresh re-pays a
 * slow or failing spawn — `opencode models` boots a background service before it answers.
 * Bounded the same way `RunnerInstallation`'s negative verdict is, and a refresh
 * asks again at once.
 */
const NEGATIVE_TTL_MS = 60_000;

/**
 * How many starts `startsAnyModel` asks in each round, the last size for
 * every round after: each start is a process of the agent's own. A round of
 * Copilot 1.0.121's refused starts took 1.8 s for one and 4.6 s for thirty,
 * so its 35 models are three rounds, well inside a client's 30 s wait (#13 F1).
 */
const MODEL_START_ROUNDS = [1, 4, 32];

function applyVariants(models: DiscoveredModel[], manifest: RunnerManifest): DiscoveredModel[] {
  const variants = manifest.modelDiscovery.variants;
  if (!variants || variants.length === 0) return models;
  // Only fill in models whose variants are empty (e.g. --help parsing or
  // canonical-alias fallback). Models that already carry per-model variants
  // from the API must keep them — the static list is a fallback, not an override.
  return models.map((m) => (m.variants.length > 0 ? m : { ...m, variants }));
}

function listDir(dir: string): string[] {
  try {
    return fsSync.readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * Resolve an auth token from a manifest's `apiDiscovery.auth` list. Each method
 * is tried in order; the first that yields a non-empty token wins.
 *
 * - `env`: reads `varName` from the runner's environment
 * - `file`: reads a JSON file at `path` (with `~` expansion) and extracts the
 *   value at `jsonPath` (dot-notation, e.g. `claudeAiOauth.accessToken`)
 *
 * Returns `{ header, value }` ready to set on the fetch `headers` object, or
 * `null` when no auth method yields a token.
 */
function resolveApiAuth(authMethods: ApiAuthMethod[], env: RunnerEnv): { header: string; value: string } | null {
  for (const method of authMethods) {
    try {
      let token: string | undefined;
      if (method.type === 'env') {
        token = env[method.varName] || (method.shared ? sharedProviderCredentials(env)[method.varName] : undefined);
      } else {
        const filePath = expandRunnerHome(typeof method.path === 'function' ? method.path(env) : method.path, env);
        if (!filePath || !fsSync.existsSync(filePath)) continue;
        const data = JSON.parse(fsSync.readFileSync(filePath, 'utf8'));
        token = method.jsonPath.split('.').reduce((obj: unknown, key: string) => {
          if (obj && typeof obj === 'object') return (obj as Record<string, unknown>)[key] as unknown;
          return undefined;
        }, data) as string | undefined;
      }
      if (token) {
        const value = method.prefix ? `${method.prefix}${token}` : token;
        return { header: method.header, value };
      }
    } catch { /* try next auth method */ }
  }
  return null;
}

/**
 * Query an HTTP API endpoint for the model list. Used when the runner's CLI
 * has no model-listing subcommand (Claude Code). Returns the parsed models, or
 * `null` when no auth token is available or the request fails — in both cases
 * the caller falls through to command-based discovery.
 */
async function discoverFromApi(
  manifest: RunnerManifest,
  config: ApiDiscoveryConfig,
  env: RunnerEnv,
  fetchImpl?: typeof fetch
): Promise<DiscoveredModel[] | null> {
  const auth = resolveApiAuth(config.auth, env);
  if (!auth) return null;

  try {
    const headers: Record<string, string> = { ...config.headers, [auth.header]: auth.value };
    const response = await (fetchImpl ?? fetch)(config.url, { headers });
    if (!response.ok) return null;
    const data = await response.json();
    const text = JSON.stringify(data);
    return parseModelOutput(text, config.parser, manifest);
  } catch {
    return null;
  }
}

/**
 * Whether a discovery command was killed by its own timeout — the cold-CLI
 * signal (the server is still starting, the catalog is not fetched yet). A
 * non-zero exit is not this: the binary is missing, a flag was rejected, or a
 * port is busy, and none of those heal on a retry. `child_process.exec` rejects
 * a timed-out child with `killed: true`.
 */
function wasKilled(err: unknown): boolean {
  return !!err && typeof err === 'object' && (err as { killed?: unknown }).killed === true;
}

/**
 * How often one pass asks a command that answers while its server loads. A cold
 * OpenCode 2.5.1 named its free models alone for about a tenth of a second
 * before a keyed provider's joined them, and each ask takes longer than that.
 */
const LOADING_ASKS = 5;

function sameModels(a: DiscoveredModel[], b: DiscoveredModel[]): boolean {
  const ids = new Set(a.map((m) => m.modelId));
  return a.length === b.length && b.every((m) => ids.has(m.modelId));
}

async function discoverFromCommand(manifest: RunnerManifest, execImpl: ExecImpl, env: RunnerEnv, workspaceVars: WorkspaceLayer, signal: AbortSignal): Promise<{ models: DiscoveredModel[]; fromFallback: boolean; degraded: boolean }> {
  const discovery = manifest.modelDiscovery;
  const commands: DiscoveryCommand[] = discovery.discoveryCommands ?? [
    { command: discovery.command!, args: discovery.args || [], parser: discovery.parser },
  ];

  const runCommands = async (): Promise<{ models: DiscoveredModel[] | null; timedOut: boolean; degraded: boolean }> => {
    let timedOut = false;
    // An answer from a later command after one failed or named no models is
    // degraded: the manifest lists its richest source first, and OpenCode's
    // plain `models` carries no variants. Accepting and caching it would keep
    // every model's effort off. The first command's failure is expected — that
    // is how a v2 CLI declines the v1 flag — so a later one marks the answer.
    let degraded = false;
    for (const [index, cmd] of commands.entries()) {
      if (signal.aborted) break;
      try {
        // Generous timeout: a cold runner CLI may spawn its server, install
        // extensions, and fetch its catalog on first invocation after boot.
        const ask = async () => {
          const { stdout } = await execImpl(`${cmd.command} ${cmd.args.join(' ')}`, { timeout: 45000, env, ...layer(workspaceVars, env), signal });
          return parseModelOutput(stdout, cmd.parser, manifest);
        };
        let models = await ask();
        // An empty answer is left to the next command, which waits for the server.
        let settled = !cmd.answersWhileLoading || models.length === 0;
        for (let asks = 1; !settled && asks < LOADING_ASKS && !signal.aborted; asks++) {
          const next = await ask();
          settled = sameModels(models, next);
          models = next;
        }
        if (!settled) degraded = true;
        if (models.length > 0) return { models: applyVariants(mergeCanonicalAliases(models, manifest), manifest), timedOut, degraded };
        if (index > 0) degraded = true;
      } catch (err) {
        // A killed command is the cold-start shape a warm retry can recover;
        // anything else failed before a later command answered.
        if (wasKilled(err)) timedOut = true;
        if (index > 0 || wasKilled(err)) degraded = true;
      }
    }
    return { models: null, timedOut, degraded };
  };

  // Retry a degraded first pass at once: the command that failed was cold and
  // is warm by the second pass. Accepting the plain list would silently drop
  // every model's variants — and, cached, keep them off for the daemon's life.
  let result = await runCommands();
  if (!signal.aborted && result.models && result.degraded) {
    const retried = await runCommands();
    if (retried.models) result = retried;
  }
  if (result.models) return { models: result.models, fromFallback: false, degraded: result.degraded };
  if (!signal.aborted && result.timedOut) {
    const second = await runCommands();
    if (second.models) return { models: second.models, fromFallback: false, degraded: second.degraded };
  }

  return { models: applyVariants(buildFallbackModels(manifest), manifest), fromFallback: true, degraded: result.degraded };
}

/**
 * Merge `manifest.modelDiscovery.canonicalAliases` into a successful discovery
 * result. Discovered models take precedence (they reflect the installed CLI);
 * any canonical alias NOT already present is appended, so stable `--model`
 * contracts that the CLI's help text omits (e.g. Claude's 'haiku') are always
 * offered. Only applies when `canonicalAliases` is declared.
 */
function mergeCanonicalAliases(discovered: DiscoveredModel[], manifest: RunnerManifest): DiscoveredModel[] {
  const canonical = manifest.modelDiscovery.canonicalAliases;
  if (!canonical || canonical.length === 0) return discovered;
  const seen = new Set(discovered.map((m) => m.modelId));
  const gaps = canonical
    .filter((f) => !seen.has(f.modelId))
    .map((f) => ({
      modelId: f.modelId,
      modelLabel: f.modelLabel,
      runnerProvider: f.modelId.includes('/') ? f.modelId.split('/')[0] : undefined,
      variants: [],
    }));
  return gaps.length > 0 ? [...discovered, ...gaps] : discovered;
}

function buildFallbackModels(manifest: RunnerManifest): DiscoveredModel[] {
  const list = manifest.modelDiscovery.canonicalAliases ?? manifest.modelDiscovery.fallbackModels ?? [];
  return list.map((m) => ({
    modelId: m.modelId,
    modelLabel: m.modelLabel,
    runnerProvider: m.modelId.includes('/') ? m.modelId.split('/')[0] : undefined,
    variants: manifest.modelDiscovery.variants || [],
  }));
}

function parseModelOutput(stdout: string, parser: ModelDiscoveryParser | undefined, manifest: RunnerManifest): DiscoveredModel[] {
  return typeof parser === 'function' ? parser(stdout, manifest) : parseLineByLine(stdout);
}

function parseLineByLine(stdout: string): DiscoveredModel[] {
  return stdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 50)
    .map((line) => {
      const parts = line.split(/\s+/);
      const id = parts[0];
      const label = parts.slice(1).join(' ') || id;
      return { modelId: id, modelLabel: label, runnerProvider: id.includes('/') ? id.split('/')[0] : undefined, variants: [] };
    });
}

/**
 * @internal Per-runner executor-model discovery. This is the *implementation*
 * behind ModelResolver, not part of the public package API — construct it only
 * through ModelResolver (see CONTEXT.md "ModelResolver"). The resolver owns the
 * cache lifecycle via `discover()` + `clear()`.
 */
export class ModelDiscovery {
  private cache: Map<string, DiscoveredModel[]> = new Map();
  /**
   * Degraded results (a fallback list, or empty) remembered for
   * {@link NEGATIVE_TTL_MS}. They are deliberately not cached — a transient
   * failure must heal — but re-running a failing CLI on every lookup is the
   * other extreme.
   */
  private misses: Map<string, { models: DiscoveredModel[]; at: number }> = new Map();
  /**
   * Discoveries still running, so a second lookup of the same runner joins the
   * first instead of spawning the CLI again. A slow CLI is the case this
   * exists for: a planner switch and a runner-list refresh land inside one
   * another's wait, and two `opencode models` calls race each other for the
   * same background service.
   */
  private inflight: Map<string, Promise<DiscoveredModel[]>> = new Map();
  /**
   * Why a runner's last discovery listed nothing, where the runner said: a
   * surface shows the way to sign in rather than an empty list that a refresh
   * cannot fill (ADR-0060, R9).
   */
  private unlisted: Map<string, Exclude<UnlistedReason, 'pending'>> = new Map();
  /** The credential hook's own refusal, for a runner unlisted as `no-credential`. */
  private refusals: Map<string, string> = new Map();
  /** The vendor whose catalog failed, and why, for a runner unlisted as `no-answer` because its key's catalog did, not the agent. */
  private failedCatalogs: Map<string, RunnerKeyCatalogFailure> = new Map();
  /** Why a runner whose tasks may still have models leaves its planner none, where its key route says so. */
  private plannerUnlisted: Map<string, PlannerUnlisted> = new Map();
  /** Bumped by every `clear()`: a discovery begun before one answers its own lookups but fills no cache. */
  private generation = 0;
  /** Bumped per runner by {@link forget}, as `generation` is for every runner. */
  private forgotten: Map<string, number> = new Map();
  private readonly abort = new AbortController();
  dispose(): void { this.abort.abort(); this.clear(); }
  private registry: RunnerRegistry;
  private execImpl: ExecImpl;
  private fetchImpl?: typeof fetch;
  private appServerClient: AppServerClientImpl;
  private acpClient: AcpClientImpl;
  private accountClient: AccountClientImpl;
  private readFileImpl: (path: string) => string | null;
  private now: () => number;
  private env: () => Promise<RunnerEnv>;
  private workspaceEnv: () => Promise<WorkspaceLayer>;
  private workspace: () => string | undefined;

  constructor(
    registry: RunnerRegistry,
    execImpl: ExecImpl = defaultExec,
    fetchImpl?: typeof fetch,
    appServerClient: AppServerClientImpl = defaultAppServerClient,
    readFileImpl?: (path: string) => string | null,
    now: () => number = Date.now,
    env: () => Promise<RunnerEnv> = async () => process.env,
    acpClient: AcpClientImpl = defaultAcpClient,
    /** The workspace whose account `env` is, under which an ACP answer is recorded as the sign-in verdict (ADR-0052). */
    workspace: () => string | undefined = () => undefined,
    /** The workspace's own variables, and an account's, over `env`: inherited as a workspace's are, so a key it sets on purpose reaches the probe as it reaches a task (ADR-0016). */
    workspaceEnv: () => Promise<WorkspaceLayer> = async () => ({}),
    /** With an agent stood in for, its account's server is not asked either, unless it is stood in for too. */
    accountClient: AccountClientImpl = acpClient === defaultAcpClient ? askAccountModels : async () => null,
  ) {
    this.accountClient = accountClient;
    this.workspace = workspace;
    this.workspaceEnv = workspaceEnv;
    this.registry = registry;
    this.execImpl = execImpl;
    this.fetchImpl = fetchImpl;
    this.appServerClient = appServerClient;
    this.acpClient = acpClient;
    this.now = now;
    this.env = env;
    this.readFileImpl = readFileImpl ?? ((filePath: string) => {
      try {
        const file = expandRunnerHome(filePath);
        return file ? withoutBom(fsSync.readFileSync(file, 'utf8')) : null;
      } catch {
        return null;
      }
    });
  }

  /**
   * App-server discovery chain (ADR-0004): live `model/list` over stdio
   * JSON-RPC first, the runner's own on-disk catalog cache second. Returns
   * null when both fail so `discover()` falls through to the remaining
   * methods.
   */
  private async discoverFromAppServer(manifest: RunnerManifest, env: RunnerEnv, workspaceVars: WorkspaceLayer): Promise<DiscoveredModel[] | null> {
    const config = manifest.modelDiscovery.appServer;
    if (!config) return null;

    const raw = await this.appServerClient(config.command, config.args, { env, ...layer(workspaceVars, env), signal: this.abort.signal });
    if (raw) {
      const models = parseAppServerModels(raw);
      if (models.length > 0) return models;
    }

    const cacheFile = config.cacheFile && expandRunnerHome(typeof config.cacheFile === 'function' ? config.cacheFile(env) : config.cacheFile, env);
    if (cacheFile) {
      const content = this.readFileImpl(cacheFile);
      if (content) {
        const models = parseCodexModelsCache(content);
        if (models.length > 0) return models;
      }
    }

    return null;
  }

  /**
   * Every model this runner offers, each stamped with the runner it came from.
   * The stamp lives here rather than in the parsers because this is the only
   * place that knows both — a parser sees output, not which agent produced it.
   */
  async discover(runner: string): Promise<DiscoveredModel[]> {
    const models = await this.discoverRaw(runner);
    const manifest = this.registry.getManifest(runner);
    if (!manifest) return models;
    const runnerLabel = manifest.displayName || runner;
    return models.map((m) => ({ ...m, runnerId: runner, runnerLabel }));
  }

  private discoverRaw(runner: string): Promise<DiscoveredModel[]> {
    if (this.abort.signal.aborted) return Promise.resolve([]);
    const cached = this.cache.get(runner);
    if (cached) return Promise.resolve(cached);

    const remembered = this.misses.get(runner);
    if (remembered && this.now() - remembered.at < NEGATIVE_TTL_MS) return Promise.resolve(remembered.models);

    const running = this.inflight.get(runner);
    if (running) return running;

    const started = this.discoverUncached(runner).finally(() => {
      // A `clear()` while this ran already dropped the entry, and a newer
      // lookup may have registered its own — only remove ours.
      if (this.inflight.get(runner) === started) this.inflight.delete(runner);
    });
    this.inflight.set(runner, started);
    return started;
  }

  private async discoverUncached(runner: string): Promise<DiscoveredModel[]> {
    const manifest = this.registry.getManifest(runner);
    if (!manifest) {
      return [];
    }

    const generation = this.generation;
    const forgotten = this.forgotten.get(runner) ?? 0;
    // Captured as the ask begins: the folder can move while the agent answers,
    // and a login or recheck since makes its answer stale (ADR-0052).
    const workspace = this.workspace();
    const asOf = runnerAuthClock();
    // Every runner is asked under the environment it is launched with: its
    // account, its home and its own files can all move with it.
    // An account's runner is asked under its account's folder (ADR-0082).
    // The workspace's own variables, and the account's, are also handed apart: a probe judges them as a task's start does.
    const workspaceVars = withAccountEnv(manifest, await this.workspaceEnv().catch(() => ({})));
    const launched = await this.env().catch(() => process.env);
    const env = Object.keys(workspaceVars).length > 0 ? { ...launched, ...workspaceVars } : launched;
    const found = await this.discoverFromSources(manifest, env, workspaceVars);
    const models = this.withSettingsModels(found.models, manifest, env);
    this.recordSignIn(manifest, found.acp, workspace, asOf);
    // Asked before a refresh: what the runner says now is the next lookup's to learn.
    if (generation !== this.generation || forgotten !== (this.forgotten.get(runner) ?? 0)) return models;
    this.refusals.delete(runner);
    this.failedCatalogs.delete(runner);
    this.plannerUnlisted.delete(runner);
    if (found.planner && models.every((model) => model.plannerRefusal)) this.plannerUnlisted.set(runner, found.planner);
    if (models.length > 0 || found.acp?.kind === 'signed-in') this.unlisted.delete(runner);
    // With no handshake to say why: a cacheable answer is the runner's own
    // complete, empty catalog; any other is a degraded one, which says nothing.
    else if (found.unkeyed) {
      this.unlisted.set(runner, 'no-credential');
      this.refusals.set(runner, found.unkeyed);
    } else if (found.catalogFailed) {
      this.unlisted.set(runner, 'no-answer');
      this.failedCatalogs.set(runner, found.catalogFailed);
    } else if (!found.acp) this.unlisted.set(runner, !found.cacheable ? 'no-answer' : runnerHasNoModelList(runner) ? 'no-list' : 'no-models');
    else {
      this.unlisted.set(runner, found.acp.kind);
      if (found.acp.kind === 'no-credential' && found.acp.refused) this.refusals.set(runner, found.acp.refused);
      if (found.acp.kind === 'no-answer' && found.acp.catalog) this.failedCatalogs.set(runner, found.acp.catalog);
    }
    if (found.cacheable && models.length > 0) this.cache.set(runner, models);
    else this.misses.set(runner, { models, at: this.now() });
    return models;
  }

  /**
   * What discovery's own ACP handshake says of the sign-in, recorded as a
   * turn's would be (#46 F5): an auth-required answer or a hook with no key
   * is signed out, and a session the agent opened is signed in. An ask that
   * got no answer says nothing.
   */
  private recordSignIn(manifest: RunnerManifest, acp: AcpOutcome | undefined, workspace: string | undefined, asOf: number): void {
    if (!acp || acp.kind === 'no-answer') return;
    const options = { source: 'discovery' as const, asOf };
    if (acp.kind === 'signed-in' || acp.kind === 'no-choice') recordRunnerAuth(manifest.name, { state: 'signed-in' }, workspace, options);
    // A hook with no key never asked the agent, so its verdict says what is missing rather than a sign-out.
    else if (acp.kind === 'no-credential') recordRunnerAuth(manifest.name, signedOutAuth({ ...runnerSignIn(manifest), needsKey: true }, 'no provider key'), workspace, options);
    else recordRunnerAuth(manifest.name, signedOutAuth(runnerSignIn(manifest)), workspace, options);
  }

  private async discoverFromSources(manifest: RunnerManifest, env: RunnerEnv, workspaceVars: WorkspaceLayer): Promise<{ models: DiscoveredModel[]; cacheable: boolean; acp?: AcpOutcome; planner?: PlannerUnlisted; unkeyed?: string; catalogFailed?: RunnerKeyCatalogFailure }> {
    let cacheable = true;
    let acp: AcpOutcome | undefined;
    const discovery = manifest.modelDiscovery;
    if (this.abort.signal.aborted) return { models: [], cacheable: false };

    // An in-process runner (ADR-0070) offers its own provider's catalog, on
    // the key the host holds for it too. A listing that failed offers nothing
    // this time, and is not cached behind a key that works on the next lookup.
    if (discovery.method === 'providers') {
      const provider = inProcessProvider(manifest);
      const keyed = withHostCredentials(env);
      // Unkeyed, it was asked nothing: it lacks a key, not an answer.
      if (provider && !vendorConfiguredIn(keyed, provider)) return { models: [], cacheable: false, unkeyed: providerRunnerUnconfigured(provider, manifest.displayName) };
      if (!provider) return { models: [], cacheable: false };
      try {
        const models = await discoverProviderModels(keyed, provider, this.fetchImpl);
        // A provider whose API has no list answered nothing wrong: its empty list is its complete one.
        return { models, cacheable: models.length > 0 || !hasModelList(provider) };
      } catch (err) {
        // The provider's listing, not the runner, failed: named with its cause, so a surface shows the HTTP status rather than an empty list.
        return { models: [], cacheable: false, catalogFailed: keyCatalogFailed(provider, err) };
      }
    }

    // 0. App-server JSON-RPC discovery (Codex). Live catalog first, the
    //    runner's own cache file second; falls through on total failure.
    if (discovery.appServer) {
      const appServerModels = await this.discoverFromAppServer(manifest, env, workspaceVars);
      if (appServerModels && appServerModels.length > 0) return { models: appServerModels, cacheable: true };
      // Both live and cache-file sources failed — whatever the remaining
      // methods produce is a degraded fallback; don't cache it, so a
      // transient failure heals on the next lookup.
      cacheable = false;
    }

    if (this.abort.signal.aborted) return { models: [], cacheable: false };
    // 0b. ACP discovery: the agent's own session options. A signed-out or
    //     silent agent offers nothing; the remaining methods answer instead.
    if (discovery.method === 'acp' && discovery.acp?.keyRoute) return this.discoverAcpRoutes(manifest, discovery.acp, env, workspaceVars);
    if (discovery.method === 'acp' && discovery.acp) {
      const account = await this.askAccount(manifest, discovery.acp, env, workspaceVars);
      if (account === 'no-answer') return { models: [], cacheable: false, acp: { kind: 'no-answer' } };
      if (Array.isArray(account) && account.length > 0) return { models: account, cacheable: true, acp: { kind: 'signed-in' } };
      const start = discovery.acp.modelStart;
      const started = start && discovery.acp.fallbackNeedsSession ? await this.discoverByModelStarts(manifest, discovery.acp, start, env, workspaceVars, { unnamed: Array.isArray(account), silent: account === 'silent' }) : undefined;
      if (started) return started;
      const own = await this.askOwnRoute(manifest, discovery.acp, env, workspaceVars);
      if (Array.isArray(own.answer) && own.answer.length > 0) return { models: mergeCanonicalAliases(own.answer, manifest), cacheable: true, acp: own.outcome };
      // No answer (signed out, timeout, failed start) is transient and must
      // not be cached behind a working fallback; an agent that answered with
      // no model choice is a stable answer, so the fallback may be cached.
      if (!Array.isArray(own.answer)) cacheable = false;
      acp = own.outcome;
      // An agent that opened no session starts on none of the build catalog
      // its other methods print: a signed-out account can run none of it.
      if (discovery.acp.fallbackNeedsSession && acp.kind !== 'no-choice') return { models: [], cacheable: false, acp };
    }

    if (this.abort.signal.aborted) return { models: [], cacheable: false };
    // 1. Try API discovery first (e.g. Anthropic Models API for Claude Code).
    //    Returns null when no auth token is available or the request fails —
    //    in both cases we fall through to command-based discovery.
    if (discovery.apiDiscovery) {
      const apiModels = await discoverFromApi(manifest, discovery.apiDiscovery, env, this.fetchImpl);
      if (apiModels && apiModels.length > 0) {
        return { models: applyVariants(mergeCanonicalAliases(apiModels, manifest), manifest), cacheable, acp };
      }
    }

    if (this.abort.signal.aborted) return { models: [], cacheable: false };
    // 2. Command-based discovery (CLI subcommand or --help parsing).
    if ((discovery.method === 'command' || discovery.method === 'acp') && (discovery.command || discovery.discoveryCommands?.length)) {
      const result = await discoverFromCommand(manifest, this.execImpl, env, workspaceVars, this.abort.signal);
      // A fallback-only or degraded result means the CLI (or its richer
      // catalog command) wasn't reachable — don't cache it, so a transient
      // failure (PATH, network, cold start) heals on the next lookup instead
      // of persisting until an explicit refresh.
      return { models: result.models, cacheable: cacheable && !result.fromFallback && !result.degraded, acp };
    }
    return { models: buildFallbackModels(manifest), cacheable, acp };
  }

  /**
   * The agent asked on its own route: under its runner's variables, its
   * profile's, and what its credential hook hands, less the option values
   * that only stand in for a model its variables named.
   */
  private async askOwnRoute(manifest: RunnerManifest, acp: AcpDiscovery, env: RunnerEnv, workspaceVars: WorkspaceLayer): Promise<{ answer: AcpModelsAnswer; outcome: AcpOutcome }> {
    const started = await acpStartEnv(acp, env);
    const command = runnerCommand(manifest);
    const check = acp.signInCheck ? { signInCheck: acp.signInCheck } : {};
    let asked: AcpModelsAnswer = null;
    try {
      asked = 'env' in started && command ? await this.acpClient(command, acp.args, { env: started.env, ...layer(workspaceVars, started.env), ...grantOf(started), signal: this.abort.signal, ...signedOutWords(manifest), ...check }) : null;
    } finally {
      if ('release' in started) started.release();
    }
    const placeholders = acp.placeholders ?? [];
    const answer = Array.isArray(asked) ? asked.filter((model) => !placeholders.includes(model.modelId)) : asked;
    const outcome: AcpOutcome = 'refused' in started ? { kind: 'no-credential', refused: started.refused }
      : answer === 'signed-out' ? { kind: 'signed-out' }
        : !Array.isArray(answer) ? { kind: 'no-answer' }
          : { kind: answer.length > 0 ? 'signed-in' : 'no-choice' };
    return { answer, outcome };
  }

  /** The models the agent's own server says its account runs (`acp.accountModels`); null where it has none or gives no list, `'no-answer'` where it is offline, so no start is waited on for the same. */
  private async askAccount(manifest: RunnerManifest, acp: AcpDiscovery, env: RunnerEnv, workspaceVars: WorkspaceLayer): Promise<AccountModelsAnswer> {
    const ask = acp.accountModels;
    const command = runnerCommand(manifest);
    if (!ask || !command) return null;
    const started = await acpStartEnv(acp, env);
    if (!('env' in started)) return null;
    try {
      if (ask.unlessEnv.some((name) => started.env[name])) return null;
      return await this.accountClient(command, ask, { env: started.env, ...layer(workspaceVars, started.env), ...grantOf(started), signal: this.abort.signal });
    } finally {
      started.release();
    }
  }

  /**
   * An agent whose session offers no model to choose whether or not its
   * account runs any (`acp.modelStart`, Copilot), asked by starts on the
   * models its other methods list, which answer for the agent's own
   * handshake: a session with no model opens on a stable alias whatever the
   * account runs, so it proves nothing, and leaves a session in the agent's
   * home for nothing (#13 F1, F2). Undefined where those methods list none,
   * so the handshake asks as for any agent. `unnamed`: the account's own list
   * is empty, so only the automatic choice is started. `silent`: its server
   * said nothing, so a first start as silent ends the ask.
   */
  private async discoverByModelStarts(manifest: RunnerManifest, acp: AcpDiscovery, start: NonNullable<AcpDiscovery['modelStart']>, env: RunnerEnv, workspaceVars: WorkspaceLayer, { unnamed, silent }: { unnamed: boolean; silent: boolean }): Promise<{ models: DiscoveredModel[]; cacheable: boolean; acp: AcpOutcome } | undefined> {
    const listed = unnamed
      ? { models: buildFallbackModels(manifest), fromFallback: false, degraded: false }
      : await discoverFromCommand(manifest, this.execImpl, env, workspaceVars, this.abort.signal);
    const aliases = new Set((manifest.modelDiscovery.canonicalAliases ?? []).map((alias) => alias.modelId));
    const ids = unnamed ? [] : listed.models.map((model) => model.modelId).filter((id) => !aliases.has(id));
    if (ids.length === 0 && !unnamed) return undefined;
    const opened = await this.startsAnyModel(manifest, acp, start, env, workspaceVars, ids, silent);
    if (opened === 'signed-out') return { models: [], cacheable: false, acp: { kind: 'signed-out' } };
    if (opened === 'unknown') return { models: [], cacheable: false, acp: { kind: 'no-answer' } };
    const complete = !listed.fromFallback && !listed.degraded;
    if ('automatic' in opened) {
      const automatic = listed.models.filter((model) => model.modelId === start.automatic);
      return { models: automatic, cacheable: complete && opened.automatic === 'only', acp: { kind: 'signed-in' } };
    }
    const placeholders = acp.placeholders ?? [];
    const offered = opened.filter((model) => !placeholders.includes(model.modelId));
    if (offered.length > 0) return { models: mergeCanonicalAliases(offered, manifest), cacheable: true, acp: { kind: 'signed-in' } };
    return { models: listed.models, cacheable: complete, acp: { kind: 'no-choice' } };
  }

  /**
   * What the session offers of the first start on one of `ids` that opens
   * one: the first asked alone, as an account that runs any usually runs it,
   * then four, then the rest a round at a time ({@link MODEL_START_ROUNDS}).
   * Each opened session is one the agent keeps in its home, so no more are
   * opened than it takes to know; a refused start leaves none. The automatic
   * choice is asked beside the last round, so a plan that includes nothing
   * else waits no longer for it: `only` where every model was refused,
   * `unsure` where one gave no answer. A missing sign-in refuses every start
   * alike, so the first that says so settles it.
   */
  private async startsAnyModel(manifest: RunnerManifest, acp: AcpDiscovery, start: NonNullable<AcpDiscovery['modelStart']>, env: RunnerEnv, workspaceVars: WorkspaceLayer, ids: readonly string[], silent: boolean): Promise<DiscoveredModel[] | { automatic: 'only' | 'unsure' } | 'signed-out' | 'unknown'> {
    const command = runnerCommand(manifest);
    const started = await acpStartEnv(acp, env);
    if (!('env' in started)) return 'unknown';
    try {
      if (!command) return 'unknown';
      const ask = (id: string) =>
        this.acpClient(command, [...acp.args, ...start.args(id)], { env: started.env, ...layer(workspaceVars, started.env), ...grantOf(started), signal: this.abort.signal, ...signedOutWords(manifest), modelRefused: start.refused });
      let unanswered = false;
      let at = 0;
      let round = 0;
      do {
        if (this.abort.signal.aborted) return 'unknown';
        const batch = ids.slice(at, at + MODEL_START_ROUNDS[Math.min(round, MODEL_START_ROUNDS.length - 1)]);
        round += 1;
        at += batch.length;
        const [automatic, ...answers] = await Promise.all([at < ids.length ? undefined : ask(start.automatic), ...batch.map(ask)]);
        const opened = answers.find((answer): answer is DiscoveredModel[] => Array.isArray(answer));
        if (opened) return opened;
        if (answers.includes('signed-out')) return 'signed-out';
        if (answers.includes(null)) {
          if (silent) return 'unknown';
          unanswered = true;
        }
        if (Array.isArray(automatic)) return { automatic: unanswered ? 'unsure' : 'only' };
        if (automatic === 'signed-out') return 'signed-out';
      } while (at < ids.length);
      return 'unknown';
    } finally {
      started.release();
    }
  }

  /**
   * An agent that runs on its own sign-in and on the key Ordewell holds
   * (ADR-0060, R9) lists what both run, each asked apart: its own models under
   * `sign-in:` ids, the key route's as the route names them. A route that
   * failed takes nothing from the other's list, and the whole is cached only
   * where neither failed, so the failed one is asked again.
   */
  private async discoverAcpRoutes(manifest: RunnerManifest, acp: AcpDiscovery, env: RunnerEnv, workspaceVars: WorkspaceLayer): Promise<{ models: DiscoveredModel[]; cacheable: boolean; acp: AcpOutcome; planner?: PlannerUnlisted }> {
    const command = runnerCommand(manifest);
    const ask = async (args: readonly string[], extra: Readonly<Record<string, string>>): Promise<AcpModelsAnswer> => {
      const asked = { ...env, ...acp.env, ...extra };
      return command ? this.acpClient(command, [...acp.args, ...args], { env: asked, ...layer(workspaceVars, asked), signal: this.abort.signal, ...signedOutWords(manifest) }) : null;
    };
    const [own, key] = await Promise.all([
      acp.ownRoute === false ? null : this.askOwnRoute(manifest, acp, env, workspaceVars),
      acp.keyRoute!({ env, ...(this.fetchImpl ? { fetch: this.fetchImpl } : {}), ask }).then(
        (answer) => ({ answer }),
        (err: unknown) => ({ refused: err instanceof RunnerCredentialRefusal ? err.message : null }),
      ),
    ]);
    const label = manifest.displayName || manifest.name;
    const refused = acp.keyRoute!.signInPlannerRefusal?.(env);
    const noList = acp.keyRoute!.noModelList?.(env);
    // A route that only stands in for a missing sign-in is never listed beside it, so the sign-in's ids stay bare.
    const ownModels = Array.isArray(own?.answer)
      ? own.answer.map((model) => ({ ...(acp.keyRoute!.standsIn ? model : signInListed(model, label)), ...(refused ? { plannerRefusal: refused } : {}) }))
      : [];
    // A model the agent lists under its own id may refuse the route's form of it (Qwen's settings): the agent's entry is the one that starts.
    const ownIds = new Set(ownModels.map((model) => model.modelId));
    const ownModelId = acp.keyRoute!.ownModelId;
    const keyModels = 'answer' in key && Array.isArray(key.answer)
      ? key.answer.filter((model) => !ownIds.has(ownModelId?.(model.modelId) ?? ''))
      : [];
    const seen = new Set<string>();
    const models = [...ownModels, ...keyModels].filter((model) => !seen.has(model.modelId) && seen.add(model.modelId));
    const keyAnswer = 'answer' in key ? key.answer : undefined;
    // What failed is the key's catalog, not the agent, where the route says so: it is named, so no one debugs a CLI that works.
    const catalog = keyAnswer && typeof keyAnswer === 'object' && 'catalogFailed' in keyAnswer ? { catalog: keyAnswer } : {};
    const keyFailed = keyAnswer === null || 'catalog' in catalog;
    const cacheable = !keyFailed && (own === null || Array.isArray(own.answer));
    const outcome: AcpOutcome = models.length > 0 ? { kind: 'signed-in' }
      : keyFailed ? { kind: 'no-answer', ...catalog }
        : own ? own.outcome
          : { kind: 'no-credential', refused: 'refused' in key ? key.refused : null };
    // A planner the sign-in cannot serve has only the key's models: what became of them is why it has none.
    const planner: PlannerUnlisted | undefined = !refused || keyModels.length > 0 ? undefined
      : keyFailed ? { why: 'no-answer', ...catalog }
        : 'answer' in key && Array.isArray(key.answer) ? noList ? { why: 'no-list', vendor: noList } : { why: 'no-models' }
          : { why: 'no-credential', refused };
    return { models: mergeCanonicalAliases(models, manifest), cacheable, acp: outcome, ...(planner ? { planner } : {}) };
  }

  /**
   * Append the models registered in the runner's own settings. Read on every
   * discovery rather than cached apart, so a refresh picks up an edit;
   * whatever the sources already offer keeps its entry and metadata.
   */
  private withSettingsModels(models: DiscoveredModel[], manifest: RunnerManifest, env: RunnerEnv): DiscoveredModel[] {
    const read = manifest.modelDiscovery.settingsModels;
    if (!read) return models;
    const files: RunnerSettingsFiles = {
      read: (filePath) => {
        const file = expandRunnerHome(filePath, env);
        return file ? this.readFileImpl(file) : null;
      },
      list: (dir) => {
        const expanded = expandRunnerHome(dir, env);
        return expanded ? listDir(expanded) : [];
      },
      env,
    };
    const seen = new Set(models.map((m) => m.modelId));
    const added = read(files).filter((m) => !seen.has(m.modelId));
    return added.length > 0 ? [...models, ...applyVariants(added, manifest)] : models;
  }

  clear(): void {
    this.generation++;
    this.cache.clear();
    this.misses.clear();
    this.unlisted.clear();
    this.refusals.clear();
    this.failedCatalogs.clear();
    this.plannerUnlisted.clear();
    // A refresh asks again at once; it must not join a run that began before it.
    this.inflight.clear();
  }

  /**
   * Forget one runner's catalog and why it listed nothing, so its next lookup
   * asks it again: a user's recheck of its sign-in (ADR-0052), never a
   * periodic refresh, which leaves a catalog cached until `clear()`.
   */
  forget(runner: string): void {
    this.forgotten.set(runner, (this.forgotten.get(runner) ?? 0) + 1);
    this.cache.delete(runner);
    this.misses.delete(runner);
    this.unlisted.delete(runner);
    this.refusals.delete(runner);
    this.failedCatalogs.delete(runner);
    this.plannerUnlisted.delete(runner);
    this.inflight.delete(runner);
  }

  /**
   * Why each runner whose last discovery listed nothing did, where it is
   * known, and `pending` for one still being asked with nothing held; never
   * triggers discovery.
   */
  whyUnlisted(): Record<string, UnlistedReason> {
    const why: Record<string, UnlistedReason> = Object.fromEntries(this.unlisted);
    for (const runner of this.inflight.keys()) if (!this.cache.has(runner)) why[runner] = 'pending';
    return why;
  }

  /**
   * Why each runner's planner has no model to choose, for the runners whose
   * key route says so apart from what their tasks may run; never triggers
   * discovery.
   */
  whyPlannerUnlisted(): Record<string, PlannerUnlisted> {
    return Object.fromEntries(this.plannerUnlisted);
  }

  /** The credential hook's own refusal for a runner unlisted as `no-credential`, credential-free by its type. */
  credentialRefusal(runner: string): string | undefined {
    return this.refusals.get(runner);
  }

  /** The vendor whose catalog failed, and why, for a runner unlisted as `no-answer` on its key's catalog, not the agent. */
  failedCatalog(runner: string): RunnerKeyCatalogFailure | undefined {
    return this.failedCatalogs.get(runner);
  }

  /** Whatever `discover()` has already cached for `runner` — never triggers discovery. */
  getCached(runner: string): DiscoveredModel[] | undefined {
    return this.cache.get(runner);
  }
}
