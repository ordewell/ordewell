import type { AiProvider } from '../interfaces/IConfig';
import type { DiscoveredModel } from '../models/Task';

/** See `modelDiscovery.acp.signInCheck`. An error, or an answer it does not read as signed out, opens the session as before. */
export interface AcpSignInCheck {
  method: string;
  /** Whether `result` says signed out for the agent launched with `env`, whose stored login it may look for. */
  signedOut(result: unknown, env: RunnerEnv): boolean;
}

export interface RunnerManifest {
  name: string;
  displayName: string;
  runner: RunnerLaunch;
  features: RunnerFeatures;
  modelDiscovery: RunnerModelDiscovery;
  contextFile?: string;
  contextFileAltPath?: string;
  modes?: RunnerMode[];
  /** How to ask whether the user is signed in. Absent when the runner offers no status command. */
  auth?: RunnerAuthSpec;
  /**
   * How the agent signs in where Ordewell can run no login for it, as a
   * clause the signed-out hint ends with ("run qwen and sign in there").
   */
  signIn?: string;
  /**
   * Said once per machine, the first time a task starts on this runner: what
   * a person should know before it runs on their account, such as the terms
   * it was admitted under. Absent for a runner that needs none.
   */
  firstUseNotice?: string;
  /**
   * When the first-use notice is said: on every start, or only on one that
   * runs on the agent's own sign-in, for a notice about that account's terms
   * that a start on the key Ordewell hands it does not run under. Every
   * start, where absent.
   */
  firstUseNoticeWhen?: 'always' | 'own-sign-in';
  /**
   * The agent takes several sign-ins, one per runner account (ADR-0082): the
   * variable that moves its sign-in to another folder, and the folder it signs
   * in under when that variable is unset, which is the plain runner's.
   * Declared only for an agent proven to read a fresh folder as signed out and
   * to sign in there without touching its default sign-in.
   */
  accounts?: RunnerAccountSupport;
  /**
   * Set on an account's runner only, never on a built-in manifest: the
   * registry derives that runner from its agent's manifest under the account's
   * id, label and variables, which every probe and spawn of it adds on top of
   * the workspace's (ADR-0082).
   */
  account?: RunnerManifestAccount;
}

export interface RunnerAccountSupport {
  homeVariable: string;
  /** `~`-relative, as the agent's own docs name it. */
  defaultHome: string;
}

export interface RunnerManifestAccount {
  runner: string;
  id: string;
  label: string;
  home: string;
  env: Readonly<Record<string, string>>;
}

/**
 * How a runner is started: a command on PATH, or `inProcess` for one of the
 * built-in runner's, whose loop is code shipped with Ordewell itself, on the
 * one `provider` it names (ADR-0070). An in-process runner has nothing to
 * probe with `--version` and no login of its own to run: it is installed
 * wherever its provider is configured.
 */
export type RunnerLaunch =
  | { command: string; inProcess?: never; provider?: never }
  | { inProcess: true; provider: AiProvider; command?: never };

/** The command a runner starts with, or undefined for an in-process runner. */
export function runnerCommand(manifest: Pick<RunnerManifest, 'runner'>): string | undefined {
  return manifest.runner.inProcess ? undefined : manifest.runner.command;
}

/** The provider an in-process runner runs on, or undefined for a runner with a command. */
export function inProcessProvider(manifest: Pick<RunnerManifest, 'runner'>): AiProvider | undefined {
  return manifest.runner.inProcess ? manifest.runner.provider : undefined;
}

/** The command a spawned runner starts with; asking it of an in-process one is a wiring mistake. */
export function spawnedCommand(manifest: Pick<RunnerManifest, 'runner' | 'name'>): string {
  const command = runnerCommand(manifest);
  if (command === undefined) throw new Error(`${manifest.name} runs inside Ordewell and has no command to start.`);
  return command;
}

/** How a sign-in pays: per token (an API key, a cloud account) or by a plan. */
export type RunnerBilling = 'per-token' | 'subscription';

/** What a runner's status command answered, with both streams kept apart. */
export interface RunnerAuthStatus {
  /** The exit status; never negative, since a timeout or a failed spawn is not an answer. */
  code: number;
  stdout: string;
  stderr: string;
  /** stdout and stderr together, for a reader that matches a line on either. */
  output: string;
  /** The merged probe environment, so a reader can consult the config the command read. */
  env: NodeJS.ProcessEnv;
  /**
   * What the answer is: the status command's output, or a failed turn's own
   * words. A reader that parses the status output (JSON, say) cannot parse
   * the turn's message, and one that judges a turn's words by the runner's
   * config must not let the probe's exit code guess for it.
   */
  kind: 'status' | 'turn';
}

/**
 * A runner's own answer to "is the user signed in?" — the CLI args that ask,
 * the args that log in, and how to read the answer. Declared here because a
 * surface must run the same login the runner's own CLI would, with no second
 * table to drift.
 */
export interface RunnerAuthSpec {
  /**
   * The CLI args that answer whether the user is signed in, e.g. `auth status`.
   * Absent when the runner has a login but no status command to ask (Copilot):
   * nothing is probed, the verdict stays `unknown`, and a failed turn's own
   * words (`signedOut`) are what learn it.
   */
  statusArgs?: string[];
  /** The CLI args that run the login, e.g. `auth login`. */
  loginArgs: string[];
  /**
   * The args that sign in where the browser is on another machine (ADR-0084),
   * for a login that otherwise waits for a callback on this one's loopback.
   * Absent where {@link loginArgs} already prints a link or a code to use.
   */
  remoteLoginArgs?: string[];
  /**
   * Matched against the status command's stdout+stderr when it exits non-zero,
   * and against a failed turn's own words to tell a signed-out failure from an
   * unrelated one.
   */
  signedOut?: RegExp;
  /**
   * A runner-specific reader that overrides the exit-code/regex rule. `null`
   * means the answer said nothing about the login, which stays `unknown`
   * rather than guessing from an exit code or from a line meant for another
   * credential route. The reader owns both kinds of answer — the status
   * command's output and a failed turn's own words — told apart by
   * {@link RunnerAuthStatus.kind}; where the reader exists, it is the only
   * judge of either.
   */
  read?: (answer: RunnerAuthStatus) => 'signed-in' | 'signed-out' | null;
  /**
   * How a status command that says signed in says its use is paid for;
   * undefined where the answer does not tell.
   */
  billing?: (answer: RunnerAuthStatus) => RunnerBilling | undefined;
  /**
   * What the login sets up where it is no sign-in, as a noun ("provider"
   * for goose's `goose configure`): a hint then says that is missing, not
   * that the user is signed out.
   */
  setsUp?: string;
}

export interface RunnerFeatures {
  permissionModeValues?: Record<string, string>;
  modeSettings?: Record<string, Record<string, string>>;
}

/** A runner's own reader for its catalog's output, kept beside its manifest. */
export type ModelOutputParser = (output: string, manifest: RunnerManifest) => DiscoveredModel[];

/** How discovery output becomes models: one `id label` per line, or the runner's own reader. Absent means per line. */
export type ModelDiscoveryParser = 'line-by-line' | ModelOutputParser;

export interface DiscoveryCommand {
  command: string;
  args: string[];
  parser?: ModelDiscoveryParser;
  /** The command prints what its server has loaded so far, and exits 0 with it: asked again until two answers in a row name the same models. */
  answersWhileLoading?: boolean;
}

/**
 * The environment a runner is launched with: the daemon's own, under the
 * workspace's (ADR-0016). A runner's files can move with it, as Claude Code's
 * do under `CLAUDE_CONFIG_DIR`.
 */
export type RunnerEnv = Readonly<Record<string, string | undefined>>;

/**
 * Reads an agent's provider credential from its own store for one start: the
 * variables to add to that start's environment, null when the agent needs none
 * from Ordewell, and a throw, naming the routes that would sign it in, when it
 * has none (ADR-0060, R9). What it answers holds a secret. `kind` and
 * `model` are the start's, the model as the plan names it; both are absent
 * when model discovery asks. `files` is where the files that go with a key
 * are written, as its variables name them (a settings file that turns the
 * agent's telemetry off): a private directory made on first call and removed
 * once the ask that reads them ends. A hook whose key needs one and is given
 * none hands no key.
 */
export type RunnerCredentials = ((context: { env: RunnerEnv; kind?: 'planner' | 'task'; model?: string; files?: () => RunnerFilesDir }) => Promise<Readonly<Record<string, string>> | null>) & {
  /**
   * Whether the hook can hand an agent Ordewell's `vendor` key, so a change to
   * that vendor's key or endpoint is one the agent's catalog must be asked
   * again for; undefined for a hook no vendor's key reaches.
   */
  reachesVendor?(vendor: AiProvider): boolean;
};

/** A private directory a credential hook writes the files a key goes with into. */
export interface RunnerFilesDir {
  path: string;
  /** `contents` as `fileName` there, readable by its owner alone; the file's path. */
  write(fileName: string, contents: string): string;
  /** An empty directory `name` there, its owner's alone; its path. */
  subdir(name: string): string;
}

/** What an ACP agent answered when asked for its models: its list, `signed-out`, `model-refused` for the one it was started on, or null on any other failure. */
export type RunnerAcpModelsAnswer = DiscoveredModel[] | 'signed-out' | 'model-refused' | null;

/**
 * A server of the agent's own that says which models its account runs, asked
 * with one request behind `Content-Length` headers and no session opened.
 * `read` answers null for anything but a list it knows; an empty list is an
 * account that runs no model by name, asked by a start on the automatic one.
 */
export interface RunnerAccountModels {
  args: string[];
  method: string;
  read(result: Record<string, unknown>): DiscoveredModel[] | null;
  /** What its error says when the agent's vendor could not be reached. */
  unreached: RegExp;
  /** Variables that put the agent on models of the user's own, which its account's list does not name: set, the server is not asked. */
  unlessEnv: readonly string[];
}

/** What a key route's listing may use: the runner's environment, discovery's fetch, and an ACP ask of the agent itself. */
export interface RunnerKeyRouteContext {
  env: RunnerEnv;
  fetch?: typeof fetch;
  /** The agent asked as discovery asks it, with `args` added and `env` over the start's variables. */
  ask(args: readonly string[], env: Readonly<Record<string, string>>): Promise<RunnerAcpModelsAnswer>;
}

/** A key route's listing that failed at the catalog of the vendor its key is for, named by that vendor's label: the agent was not what failed. */
export interface RunnerKeyCatalogFailure {
  catalogFailed: string;
  /** Why it failed, for a sentence that names the vendor already (`HTTP 401 Unauthorized`); never the key. */
  reason?: string;
}

/**
 * The models a start on Ordewell's key runs: `no-key` where Ordewell holds
 * none the route hands, a {@link RunnerKeyCatalogFailure} where it holds one
 * and the key's catalog could not be read, null where the agent gave no list.
 * A route that refuses every start without a key throws its refusal, as a
 * credential hook does.
 */
export interface RunnerKeyRouteModels {
  (context: RunnerKeyRouteContext): Promise<DiscoveredModel[] | 'no-key' | RunnerKeyCatalogFailure | null>;
  /**
   * Why a planner started under `env` cannot run on a model of the agent's own
   * sign-in, or undefined where it can; undefined for a route that never
   * refuses one.
   */
  signInPlannerRefusal?(env: RunnerEnv): string | undefined;
  /** The label of the vendor the route's key is for where that vendor's API has no model list, so an empty list is its plain fact, not the agent's; undefined otherwise. */
  noModelList?(env: RunnerEnv): string | undefined;
  /** The route stands in only where the agent has no sign-in of its own, so that sign-in's models keep their bare ids (`AcpKeyRoute.standsIn`). */
  standsIn?: boolean;
  /**
   * Whether a start on Ordewell's `vendor` key can list models through this
   * route, so a change to that vendor's key or endpoint is one its catalog
   * must be asked again for; undefined for a route no vendor's key changes.
   */
  reachesVendor?(vendor: AiProvider): boolean;
  /**
   * The id the agent's own listing names one of the route's models by, where
   * the agent refuses the route's form of a model it already lists under that
   * id: such a model is left to the agent's own entry. Undefined for a model
   * the route names as the agent does.
   */
  ownModelId?(modelId: string): string | undefined;
}

export type ApiAuthMethod =
  | {
    type: 'env'; varName: string; header: string; prefix?: string;
    /**
     * Also read from Ordewell's shared key store where the environment has
     * none, for an agent whose key route hands it that same key at its start
     * (ADR-0060, R9), so its picker lists what that start would run.
     */
    shared?: boolean;
  }
  /** `path` is `~` expanded; a function of the runner's environment when that relocates the file. */
  | { type: 'file'; path: string | ((env: RunnerEnv) => string); jsonPath: string; header: string; prefix?: string };

/** What a runner's settings reader may look at, with `~` expanded in every path. */
export interface RunnerSettingsFiles {
  /** The file's content, or null when it is missing or unreadable. A leading `~` is the home `env` gives the runner. */
  read(file: string): string | null;
  /** The names of the entries in `dir`, or none when it is missing. A leading `~` is read as in {@link read}. */
  list(dir: string): string[];
  env: RunnerEnv;
}

export interface ApiDiscoveryConfig {
  url: string;
  headers?: Record<string, string>;
  auth: ApiAuthMethod[];
  parser: ModelDiscoveryParser;
}

export interface RunnerModelDiscovery {
  /**
   * `acp` asks the running agent over the Agent Client Protocol first; the
   * manifest's `discoveryCommands` and aliases are what it falls back to, so a
   * runner using it still declares them. `providers` lists the catalog of the
   * provider an in-process runner runs on, as `<provider>:<model>` (ADR-0070).
   */
  method: 'command' | 'hardcoded' | 'acp' | 'providers';
  command?: string;
  args?: string[];
  parser?: ModelDiscoveryParser;
  /**
   * Stdio JSON-RPC discovery (Codex `app-server`): spawn the command, send
   * `initialize` then `model/list`, and read the catalog from the response.
   * Tried BEFORE apiDiscovery and command discovery. When the call fails,
   * `cacheFile` (the runner's own on-disk catalog cache, `~` expanded, or
   * found from the runner's environment) is read before falling through to
   * the remaining discovery methods.
   */
  appServer?: { command: string; args: string[]; cacheFile?: string | ((env: RunnerEnv) => string) };
  /**
   * ACP discovery (`method: 'acp'`): start `runner.command` with `args`, run
   * `initialize` and `session/new` in a scratch directory with no MCP servers,
   * and read the models and efforts the new session offers. No prompt is sent,
   * so nothing is billed. Any failure, signed-out included, falls through to
   * the remaining methods: discovery never gates a pick (ADR-0040).
   *
   * `env` and `credentials` are the ones the runner's ACP profile starts it
   * with, so an agent that reads its key only from its environment is asked
   * as it runs (ADR-0060, R9). A hook that refuses is no answer, and nothing
   * is spawned.
   */
  acp?: {
    args: string[];
    env?: Readonly<Record<string, string>>;
    credentials?: RunnerCredentials;
    /**
     * Model option values that stand for whatever model the agent's variables
     * named rather than one of its own (Kimi Code's `__kimi_env_model__`): left
     * out of the listing, so an agent offering only those answers, signed in,
     * with no choice.
     */
    placeholders?: readonly string[];
    /**
     * The models a start on the provider key Ordewell holds runs, for an agent
     * whose ACP profile has a key route (ADR-0060, R9). They are listed
     * beside what the agent offers on its own sign-in, asked apart from it, so
     * a route that fails takes nothing from the other; the agent's own are then
     * listed under `sign-in:` ids, which the start runs on that sign-in.
     */
    keyRoute?: RunnerKeyRouteModels;
    /** False for an agent Ordewell starts only on its key route: its own sign-in runs nothing, so it is not asked. */
    ownRoute?: boolean;
    /**
     * The manifest's other methods print the agent's build catalog, not what
     * its account runs (Copilot's `help config`): they answer only once the
     * agent opened a session, so one signed out or refusing lists nothing.
     */
    fallbackNeedsSession?: boolean;
    /**
     * How the agent is started on one model, and its words refusing it at
     * `session/new`, for an agent whose session offers no model to choose
     * whether or not its account runs any (Copilot): with
     * `fallbackNeedsSession`, the other methods' catalog is then listed only
     * once a start on one of its models opens a session, and those starts are
     * its handshake: no session is opened with no model. `automatic` is the
     * alias that lets the agent choose, which a plan may include alone
     * (Copilot Student and Free refuse every model `help config` prints and
     * open on `auto`, #940): where no other model opens it is listed by
     * itself, and a refused model is never read as a missing sign-in.
     */
    modelStart?: { args(model: string): string[]; refused: RegExp; automatic: string };
    /** Asked before `modelStart`, whose starts answer where this does not. An empty list leaves only the automatic choice to start. */
    accountModels?: RunnerAccountModels;
    /**
     * A request the agent answers before any session, whose answer says
     * whether it is signed in, for an agent whose `session/new` writes a
     * session into its home even when it refuses one (Grok Build): its own
     * route is then asked for no session while it is signed out.
     */
    signInCheck?: AcpSignInCheck;
  };
  /**
   * Optional last-resort list for a CLI that cannot enumerate
   * models. Used only when command discovery fails entirely or the CLI is
   * unavailable. Built-in manifests must NOT use this: anything listed here is
   * shown to the user as available even when it isn't.
   */
  fallbackModels?: { modelId: string; modelLabel: string }[];
  /**
   * Stable `--model` aliases that the runner's CLI always accepts but its help
   * text may omit (e.g. Claude's 'haiku'). Merged into successful discovery
   * results to fill gaps — discovered models take precedence, missing aliases
   * are appended — and used as the last resort when discovery fails entirely.
   * Unlike `fallbackModels`, entries must be stable CLI-accepted aliases
   * (contracts that always resolve), not arbitrary model IDs.
   */
  canonicalAliases?: { modelId: string; modelLabel: string }[];
  /**
   * The runner names its models `provider/model` (OpenCode), so an id of that
   * shape can be its own rather than an OpenRouter slug left from a vendor
   * planner.
   */
  providerQualifiedIds?: boolean;
  /**
   * HTTP API discovery — tried BEFORE command discovery. When the runner's CLI
   * has no model-listing subcommand (Claude Code), an API endpoint can serve as
   * the authoritative source. Auth methods are tried in order; the first that
   * yields a token is used. If no auth method yields a token or the request
   * fails, discovery falls through to `discoveryCommands` + `canonicalAliases`.
   */
  apiDiscovery?: ApiDiscoveryConfig;
  /**
   * Models registered in the runner's own settings, such as gateway IDs no
   * catalog lists, read as the runner itself resolves its settings files.
   * Appended to whatever the other methods produced, success or fallback: an
   * ID they already offer keeps their entry. Missing or unreadable files add
   * nothing.
   */
  settingsModels?: (files: RunnerSettingsFiles) => DiscoveredModel[];
  preferredPatterns?: { id: string; label: string }[];
  variants?: { id: string; label: string }[];
  discoveryCommands?: DiscoveryCommand[];
}

export interface RunnerMode {
  id: string;
  label: string;
  description: string;
  /** CLI value passed to the runner's permission/mode flag. Defaults to id if omitted. */
  cliValue?: string;
  /** Marks this mode as the runner's most permissive mode — the resolved default when autonomous mode is ON. */
  autonomous?: boolean;
  /** Marks this mode as the runner's conservative build mode — the resolved default when autonomous mode is OFF. */
  safe?: boolean;
  /** Marks this mode as the runner's read-only mode — what a task the planner marks read-only runs in (ADR-0031). */
  readOnly?: boolean;
  /** The mode runs under an OS sandbox, so a host where the runner's sandbox cannot start cannot offer it. */
  sandboxed?: boolean;
  /**
   * Why this mode cannot be used on this host. Set by the registry from a host
   * probe, never by a manifest: a mode with a reason is listed, so the user is
   * told, but never assigned, kept or run.
   */
  unavailable?: string;
}

export interface RunnerEntry {
  manifest: RunnerManifest;
}
