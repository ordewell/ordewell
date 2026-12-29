import type { AiProvider } from '../../interfaces/IConfig';
import type { RunnerManifest } from '../../plugins/types';
import type { KeySignInRoute } from '../signInHint';
import type { FirstUseNotice, TaskRunnerFlags } from './AgentAdapter';
import type { AcpToolCall } from './acpSchema';
import { AcpAdapter } from './AcpAdapter';
import { acpOrdewellBinding } from './acpOrdewell';
import { checkKeyRoute, grantKey } from './acpKeyRoute';
import { checkFileNames } from './acpPrivateDir';
import { acpRoles } from './acpRoles';
import type { KeyGrant, RunnerConnector } from './connectors';
import type { LimitMessages } from './limitMessages';
import type { ProviderApi } from './ordewellProvider';
import { NO_SERVERS, type RepoConfigReader } from './repoConfig';

/**
 * How a task's instructions reach an ACP agent, which has no system-prompt
 * field of its own (ADR-0018, C2; ADR-0060, R6). Never a file in the task's worktree: the
 * agent's own channel outside it where the agent has one, the first prompt of
 * each process otherwise.
 */
export type AcpInstructionsRoute =
  /** Ahead of the first prompt every process is sent, a resumed one's too. */
  | { kind: 'prompt' }
  /** In `session/new`'s `_meta` under `key`, a field the agent documents. */
  | { kind: 'meta'; key: string }
  /**
   * An owner-only file outside the worktree, named to the agent by a flag or
   * an environment variable, or found by name in a private directory the
   * variable names, for an agent that loads instruction files from the
   * directories it is given.
   */
  | { kind: 'file'; fileName: string; pass: { flag: string } | { env: string } | { envDir: string } };

/** Ordewell's MCP server as a settings file renders it: the token travels in `headers`, as in `session/new`. */
export interface AcpMcpEntry {
  name: string;
  url: string;
  headers: Readonly<Record<string, string>>;
}

/**
 * How Ordewell's MCP server reaches an agent that does not take it from
 * `session/new`: some agents store the servers given there and never connect
 * to them, and advertise no `mcpCapabilities.http`, yet load MCP servers from
 * a settings file of their own (ADR-0060, R4). The file holds the attempt's
 * token, so it is written owner-only into the process's private directory,
 * never the worktree, named to the agent by `pass`, removed with the process,
 * and swept at a later start if Ordewell died first. The attach is still judged
 * by the server's record of the token's first use, never by the file's being
 * written.
 */
export interface AcpMcpConfigRoute {
  kind: 'file';
  /** The name the agent's settings file has, inside the process's private directory. */
  fileName: string;
  /** The whole file, in the agent's own settings format, holding only Ordewell's server. */
  render(mcp: AcpMcpEntry): string;
  /** The environment variable the agent reads the settings file's path from. */
  pass: { env: string };
}

/**
 * How the plan's mode reaches the agent at spawn (ADR-0001; ADR-0060, R7): its own switch,
 * so the agent asks nothing a mode already settled. Without one the adapter
 * answers the agent's requests per the manifest's mode settings.
 */
export type AcpModeRoute =
  /** Arguments that put the agent in the mode the flags name, such as an allow-all flag. */
  | { kind: 'args'; args(flags: TaskRunnerFlags): readonly string[] }
  /** `session/set_mode` to the flags' `permissionMode`: the agent's own mode id, through the manifest's `permissionModeValues`. */
  | { kind: 'session-mode' }
  /** Variables that put the agent in the mode the flags name, for an agent with neither a mode flag nor ACP modes (DeepSeek Harness). */
  | { kind: 'env'; env(flags: TaskRunnerFlags): Readonly<Record<string, string>> };

/**
 * What an agent may do past a writable task. Each role is claimed only on
 * evidence (ADR-0026, ADR-0046; ADR-0060, R3): {@link AcpProfile.restricted} takes the
 * agent's own write and shell tools away and holds under ACP, Ordewell refuses
 * every edit, delete, move and command the agent still asks for, and a
 * recorded live run shows a write and a command refused with nothing left
 * behind. A planner also runs nothing the repository's config names (ADR-0028).
 */
export interface AcpRoles {
  /** The connector's `plans`: the agent can be the planner. */
  plans: boolean;
  /** The manifest has a mode tagged `readOnly` (ADR-0031), so ModeResolver can assign a read-only task. */
  readOnly: boolean;
}

/** A permission request, with the turn's first report of the same call where the agent sent one. */
export interface AcpAskedCall {
  request: AcpToolCall;
  report?: AcpToolCall;
}

/** What a profile reads of a call to one of the user's MCP servers: whose tool it is, or why the person is not asked about it. */
export type AcpMcpReading = { server: string; tool: string } | { refused: string };

/**
 * Where a key route pinned the key one spawn carries (ADR-0060, R9). None of
 * it is a secret, so a file may be rendered from it.
 */
export interface AcpKeyEndpoint {
  /** Ordewell's vendor the key is for. */
  vendor: AiProvider;
  /** The endpoint the key goes to: the one Ordewell reaches that vendor at, never another. */
  baseUrl: string;
  /** The plan's model, else Ordewell's planner model where the planner was named as this vendor; absent when neither names one. */
  model?: string;
  /**
   * What the key's catalog states of a model the route declares to the agent
   * ({@link AcpKeyRoute.declaredModel}), read at the start; absent where it
   * states neither or could not be read, and the agent's own default holds.
   */
  sizes?: { contextWindow?: number; maxOutputTokens?: number };
}

/**
 * A file a start hands the agent in its private directory. A restricted start
 * hands it for an agent with no deny flag of its own: a settings file that
 * registers a hook refusing writes and commands, or the hook's script, or a
 * settings file that denies the agent's own tools in a home of configuration
 * {@link AcpRestriction.configDirs} moves (ADR-0060, R3). A key route hands it
 * on every start it hands a key, for an agent that reaches a provider only
 * through its own settings (R9).
 */
export interface AcpRestrictedFile {
  /** Its name in the process's private directory, under one of the config homes for a file the agent finds there. */
  fileName: string;
  /**
   * The whole file, from the private directory's path, so one file can name
   * another there: a hook's settings name its script; and, on a start a key
   * route hands a key, from where that key was pinned and the variables the
   * start would have without the route (where the agent's own settings are
   * found). Nothing of the attempt reaches it, neither the provider
   * credential nor the token, and what it copies of the agent's own settings
   * is no secret (goose's provider name, Gemini's system settings), so the
   * file never holds one; Ordewell's server reaches the agent by
   * `session/new` or {@link AcpProfile.mcpConfig}. A key route's may throw,
   * where it cannot write the file it must: the key is then not handed.
   */
  render(dir: string, endpoint?: AcpKeyEndpoint, env?: Readonly<Record<string, string | undefined>>): string;
  /** Absent: the agent finds it by another file's naming it. */
  pass?: { env: string } | { flag: string };
}

/**
 * What turns the agent's own telemetry and trace upload off: variables,
 * arguments, or a setting in some of its key route's own files, named here.
 * A key route must name at least one, so no key reaches an agent that would
 * report to its vendor what it was started with (ADR-0060, R9).
 */
export interface AcpTelemetryOff {
  env?: Readonly<Record<string, string>>;
  args?: readonly string[];
  /** The `fileName`s of the route's {@link AcpKeyRoute.files} that turn it off. */
  files?: readonly string[];
}

/**
 * The agent's own login, read from where the agent keeps it, for an agent
 * whose ACP start does not read its own store (Cline): handed to the start
 * ahead of any key saved in Ordewell, as the agent's own choice.
 */
export interface AcpOwnStore {
  /**
   * The variables that start the agent on its own login, or why it has none,
   * worded to end a sentence of the refusal. What it answers holds a secret:
   * it reaches the start's environment and nothing else (ADR-0051).
   */
  read(env: Readonly<Record<string, string | undefined>>): Promise<{ env: Readonly<Record<string, string>> } | { none: string }>;
  /** The refusal of a start with neither its own login nor a key the route hands, from why the store had none. */
  refusal(none: string): string;
}

/**
 * How the key configured in Ordewell reaches an agent that reads a provider
 * key from its spawn, as data: the variables, the files and the config homes
 * that carry it, always with its endpoint pinned and the agent's telemetry
 * off, and never over the agent's own sign-in (ADR-0060, R9). A start it
 * hands no key spawns as the profile would without it.
 */
export interface AcpKeyRoute {
  /** The agent's own variables that already name its provider: where any is set, the route hands nothing and writes nothing. */
  userVariables: readonly string[];
  /**
   * Whether the agent's own settings files already name its provider or its
   * sign-in, so the route hands nothing, as for {@link userVariables}; `cwd`
   * is the workspace its session opens in, whose own settings the agent
   * loads too, absent where it opens in none of the person's (discovery).
   */
  ownSettings?(env: Readonly<Record<string, string | undefined>>, cwd?: string): boolean;
  /** Ahead of the key, the agent's own login from its own store, which wins over it. */
  ownStore?: AcpOwnStore;
  /** The API the agent speaks to the key's vendor; an OpenAI-compatible endpoint when absent. */
  api?: ProviderApi;
  /** Whether the agent can be pinned to Ordewell's `vendor` at `baseUrl`, the endpoint Ordewell reaches it at. */
  reaches(vendor: AiProvider, baseUrl: string): boolean;
  /**
   * The agent sends the key to an endpoint of its own for the vendor, which
   * no variable the route hands moves, and one that would is among
   * {@link userVariables} (Gemini CLI's, Cline's per provider): the route
   * pins it by {@link reaches} accepting a vendor only where Ordewell reaches
   * it at that same endpoint, and names none in the spawn. `held` are the
   * variables that would still move it from a file the agent loads as it
   * starts (the `.env` Gemini reads from its workspace, which sets only what
   * its environment lacks): the route's {@link env} hands each empty, which
   * the agent reads as unset, and a spawn that does not is refused.
   */
  agentPinsEndpoint?: { held: readonly string[] };
  /**
   * The plan's model as the key's vendor names it, for an agent that lists
   * the route's models in a form of its own (Qwen's runtime ids): undefined
   * for a model the start does not hand the agent, which then gets Ordewell's
   * planner model where that is the vendor's. Absent: the plan's model as is.
   */
  vendorModel?(planned: string): string | undefined;
  /** The agent's own variable for its model: where the user set it, it is theirs, and the route names no model. */
  userModelVariable?: string;
  /**
   * The endpoint as the agent is handed it, for an agent that takes the
   * vendor's host and adds the API's path itself (goose's `OPENROUTER_HOST`):
   * what the spawn must name for the key to count as pinned. The base URL
   * when absent.
   */
  pinnedAt?(endpoint: AcpKeyEndpoint): string;
  /**
   * The variables that carry the key, in the agent's own names, and with it
   * the endpoint and the model where the agent reads them from its variables.
   * The endpoint must be in these or in a file of the route:
   * a spawn where it is in none is refused, since the agent would send the key
   * to its own default.
   */
  env(key: string, endpoint: AcpKeyEndpoint): Readonly<Record<string, string>>;
  /** Written owner-only in the process's private directory on every start the route hands a key, rendered from the endpoint, never the key. */
  files?: readonly AcpRestrictedFile[];
  /** Variables moved to a home of the start's own on every start the route hands a key, as {@link AcpRestriction.configDirs} are. */
  configDirs?: readonly string[];
  /**
   * Variables moved to a home of its own, gone with it, only where the agent
   * is asked for the route's models: the homes it writes a session into on
   * `session/new` alone (dsh), which a task's start keeps as the user's.
   */
  listingDirs?: readonly string[];
  /**
   * Those homes hold the agent's saved sessions, which go with the process
   * that made them: a start the route hands a key takes up no earlier
   * session, and says so as an agent that offers no resume does, so a
   * Continue is not offered the same failure again (ADR-0018, K1).
   */
  homeHoldsSessions?: boolean;
  telemetryOff: AcpTelemetryOff;
  /**
   * The key only stands in for a provider the agent lacks (goose): a start the
   * agent's own settings sign in is never handed it, so its own models and the
   * route's are never listed together, and its own keep their bare ids.
   */
  standsIn?: boolean;
  /** The refusal of a start that needs a key the route cannot hand, as a planner whose controls move the home its own sign-in is in; none when absent. */
  withoutKey?(kind: 'planner' | 'task'): string | undefined;
  /**
   * The key's variables sign the agent in only with a model named, so a start
   * the route hands a key without one is refused rather than run on whatever
   * the agent would pick (Kimi Code). Absent: the route names its own default.
   */
  modelRequired?: boolean;
  /**
   * For a vendor whose whole catalog a start on the route can run, by the
   * vendor's own ids (dsh's OpenRouter route, whose patch declares a model its
   * bundled catalog lacks): how the agent's listing meets that catalog. Its
   * listing is then the catalog's models that take tools, each as the agent
   * lists it where it does, so it offers none the key cannot reach and misses
   * none it can. Absent, or undefined for a vendor: the agent's list alone.
   */
  servesCatalog?(vendor: AiProvider): AcpCatalogIds | undefined;
  /**
   * The catalog id of the start's model where the route declares it to an
   * agent that would otherwise size it by a guess of its own (a model dsh's
   * bundled catalog lacks): the start reads its sizes from the key's catalog,
   * the one the listing reads, into {@link AcpKeyEndpoint.sizes}.
   */
  declaredModel?(endpoint: AcpKeyEndpoint): string | undefined;
}

/** How a route's model ids and its vendor's catalog ids name the same model. */
export interface AcpCatalogIds {
  /** The catalog id of a model the agent listed, or undefined for one of a route the key is not for. */
  catalogId(listed: string): string | undefined;
  /** The id a start names a catalog model the agent did not list by. */
  unlisted(catalogId: string): string;
}

/**
 * Another build that answers to the agent's command, on which its restriction
 * is not shown to hold. A restricted start refuses it, and refuses as well
 * what it cannot tell from it: only a command that names itself as the build
 * the restriction was recorded on is started.
 */
export interface AcpUntestedBuild {
  /** Whether a file of this name, the one the command leads to with its links followed, is that build's. */
  file(name: string): boolean;
  /** Whether a line the command prints for `--version` is that build's. */
  versionLine(line: string): boolean;
  /** Whether a line the command prints for `--version` is the recorded build's. */
  testedLine(line: string): boolean;
  /** Whether `initialize`'s `_meta` is the recorded build's: the process that will do the work, whatever the command led to when it was asked. */
  testedAnswer(meta: Readonly<Record<string, unknown>> | null | undefined): boolean;
  /** What the refusal says after naming the start it refused, with a command `platform`'s shell takes; `unclear` where nothing named the build. */
  refusal(platform: NodeJS.Platform, found: 'untested' | 'unclear'): string;
}

/** Spawn-level controls that take the agent's own write, shell and web tools away. */
export interface AcpRestriction {
  args: readonly string[];
  env?: Readonly<Record<string, string>>;
  /**
   * Start the agent in a private directory of its own, the session's cwd and
   * its temp directory too, for an agent that takes the directory it starts in
   * as configuration to load: its hooks run the repository's code, and no
   * switch of its own turns them off (ADR-0028). The directory holds only
   * what this start hands the agent: the instructions, as its own, the MCP
   * settings file where the profile has one, and {@link files}. The agent then
   * reaches the workspace only by asking, and every read is put to the
   * envelope (ADR-0060, R3).
   */
  privateCwd?: boolean;
  /**
   * Written owner-only into the process's private directory, never the
   * worktree, and gone with it, for an agent whose own controls are a settings
   * file or a hook rather than a flag. A layer under the adapter's refusal of
   * every edit, delete, move and command by its kind, never in place of it.
   */
  files?: readonly AcpRestrictedFile[];
  /**
   * The `fileName`s of {@link files} that keep the agent's telemetry off. A
   * restricted file of the same name as one of its key route's
   * {@link AcpTelemetryOff.files} is written in its place, so it must be
   * named here, or the profile is refused at load (ADR-0060, R9).
   */
  telemetryOff?: readonly string[];
  /**
   * Variables that move the agent's home of configuration, each set to an
   * owner-only directory of this start's own in its private directory, empty
   * but for the {@link files} named inside it, so the user's global settings,
   * rules, hooks, plugins and skills do not load. What the agent keeps there
   * goes with the process.
   */
  configDirs?: readonly string[];
  /**
   * A command of the agent's own that checks the {@link files} as the agent
   * will read them, run with the start's homes in its directory before the
   * agent is started, for an agent that takes a file it cannot read as no
   * restriction at all: anything but exit 0 refuses the start, so the agent
   * never runs on a config it failed open on (ADR-0060, R3).
   */
  check?: { args: readonly string[] };
  /** A build of the command these controls are not shown to hold on, which the start refuses before the agent runs. */
  untestedBuild?: AcpUntestedBuild;
  /**
   * The restricted start registers Ordewell's tools alone, so the agent's
   * report of a call to any other tool means the restriction did not hold,
   * whatever the call is and whether or not the agent asks: the session ends
   * on that report, before the call is answered or another is made. For an
   * agent that runs some of its own calls without asking, which no refusal
   * of a request can reach.
   */
  ordewellToolsOnly?: boolean;
  /**
   * The agent's own tool that loads a deferred tool's schema, for an agent
   * that refuses a call of an MCP tool the model has not loaded first: a
   * planner's or read-only task's first prompt tells the model to load each
   * Ordewell tool with it, as the recordings of those starts show working
   * (ADR-0060, R3). A writable start's prompt stays as its recordings have it.
   */
  toolSearch?: string;
  /**
   * The agent's own mode a restricted session runs in, for an agent whose mode
   * decides whether it asks before each of its own calls: put on the session
   * before the first prompt, as a task's mode is, and held there, so a start
   * the agent leaves in another mode fails before any turn (ADR-0060, R3). A
   * writable task keeps the plan's mode.
   */
  mode?: string;
}

/**
 * The agent's own tools that start another agent, hand one work or read what
 * it did, and where a request names the tool it is for. A planner and a
 * read-only task start none (ADR-0026): the restricted start withholds them,
 * and a request for one is refused by name whatever kind it arrives as, so a
 * setting that fails open is still caught.
 */
export interface AcpDelegation {
  tools: readonly string[];
  /** The agent's own name for the tool a request is for, read where the agent puts it; null where the call does not say. */
  toolOf(call: AcpAskedCall): string | null;
  /**
   * Notifications the agent sends about a subagent's work, which carry no
   * request to refuse: on a restricted start one means a subagent got past
   * what withholds it, so the process is ended.
   */
  notices?: readonly string[];
}

/** What an extension request's answer may depend on: the start it came to, never a person. */
export interface AcpExtensionContext {
  kind: 'planner' | 'task';
  /** A planner's start or a read-only task's, under {@link AcpProfile.restricted}. */
  restricted: boolean;
}

/**
 * The answer to one of the agent's own client-bound methods. `params` is
 * whatever the agent sent, so a handler narrows it; undefined means the
 * request is not one it can answer, and the agent hears "method not found",
 * as it would with no handler at all.
 */
export type AcpExtensionHandler = (params: unknown, context: AcpExtensionContext) => Record<string, unknown> | undefined;

/**
 * Everything one ACP agent needs past the protocol itself: a profile is data,
 * so a new agent is a profile and a manifest, not an adapter (ADR-0060, R1).
 */
export interface AcpProfile {
  /** The runner's manifest: its command, display name, modes and login. */
  manifest: RunnerManifest;
  /** The arguments that make the command speak ACP on stdio. */
  args: readonly string[];
  env?: Readonly<Record<string, string>>;
  /**
   * How a key saved in Ordewell reaches the agent (ADR-0060, R9). Absent:
   * never; the agent signs in on its own, and its spawn carries no key from
   * Ordewell.
   */
  keyRoute?: AcpKeyRoute;
  /**
   * The key in Ordewell that signs the agent in besides its own login: the one
   * {@link keyRoute} hands, which the signed-out hint names (ADR-0052).
   */
  signInRoute?: KeySignInRoute;
  /** The oldest agent version this profile was checked against, compared with the version {@link version} reads. */
  minVersion?: string;
  /**
   * Where the agent says its version, which `minVersion` is held to at
   * `initialize`; `agentInfo.version` when absent. `meta`: under `key` in
   * `initialize`'s `_meta`, for an agent that sends no `agentInfo` (Grok
   * Build). `cli`: only its CLI's `--version`, which discovery compares, for
   * an agent whose `agentInfo` names its ACP package's version rather than
   * its own (DeepSeek Harness): the start then holds no floor of its own.
   */
  version?: { from: 'agentInfo' } | { from: 'meta'; key: string } | { from: 'cli' };
  /** How long `initialize`, `session/new` and the mode switch may each take; 30 s when absent. */
  initTimeoutMs?: number;
  /**
   * How long the agent may take to first use its Ordewell token before the
   * attach counts as missed, from its start or, under `attach: 'firstTurn'`,
   * from the first turn's; MCP_ATTACH_TIMEOUT_MS when absent.
   */
  attachTimeoutMs?: number;
  /**
   * When the agent first uses its Ordewell token (ADR-0060, R5). `sessionNew`,
   * the default: by the time its session is open, so the first turn is sent
   * only once it has. `firstTurn`: only once a prompt starts its runtime, as an
   * agent that connects its MCP servers then does, so the first turn is the
   * check: a task's prompt, or a planner's goal or message. That turn is kept
   * only if the token is used before it ends; otherwise it is discarded with
   * its process, unheard.
   */
  attach?: 'sessionNew' | 'firstTurn';
  /**
   * The Ordewell tool a permission request is for, by its name on the server,
   * or null for any other call. Each agent words MCP calls its own way, in the
   * request and in the turn's report of the same call, so the profile reads
   * them; the binding then matches the result exactly (ADR-0022, S3). It is
   * decided before the call's kind is read, so a profile should not lean on
   * the kind: that is the agent's guess at what an MCP tool does.
   */
  ordewellTool(call: AcpAskedCall): string | null;
  /**
   * How the agent names a call of the user's own MCP servers: the server and
   * tool one names, or null for any other call. A restricted start puts such a
   * call to the planner's envelope as an MCP request, as Claude Code's are
   * (ADR-0026), in place of refusing it by its kind, the agent's guess at what
   * an MCP tool does; the planner's usual approval rules then decide it. A
   * reader answers only from what the model cannot word in a call of the
   * agent's own tools, and refuses, with the reason, an MCP call whose server
   * it cannot tell for certain.
   *
   * `none`: why nothing is read, for an agent whose planner has none of those
   * servers. A profile that plans must answer one way or the other.
   */
  mcpTool?: ((call: AcpAskedCall) => AcpMcpReading | null) | { none: string };
  /**
   * The paths a read or a search of the agent's own reaches, as its arguments
   * name them, for an agent that leaves them out of the call's `locations`.
   * Read only on a restricted start, for a call whose kind is `read` or
   * `search`; each is resolved against the session's cwd and judged by the
   * same envelope as a location, so it grants nothing a location would not
   * (ADR-0008, ADR-0060 R3), and one not on disk refuses the call. None when
   * absent, or when the call names none.
   */
  askedPaths?(call: AcpToolCall): readonly string[];
  /**
   * The ACP kind of one of the agent's own calls, read from what the agent
   * names the tool, for an agent that asks about every call as `other`. A
   * restricted start refuses a call that any of its kinds says writes, runs a
   * command or leaves the mode (ADR-0060, R3); this kind is read for that
   * refusal alone, so naming one never grants a call.
   */
  kindOf?(call: AcpAskedCall): string | undefined;
  /** The name the agent calls an Ordewell tool by, given its name on the server; the server's own name when absent. */
  toolName?(tool: string): string;
  /**
   * A task's instructions name its ending tool as {@link toolName} has it,
   * ahead of the completion contract, which names it bare: for an agent whose
   * model reaches an MCP tool only through a tool of its own that takes the
   * full name, where a call by the bare name fails (Grok Build's `use_tool`).
   * A planner's instructions list every tool by that name already.
   */
  namesTools?: boolean;
  /** Arguments that run the agent on the plan's model; absent when the agent cannot be told one at spawn. */
  modelArgs?(model: string): readonly string[];
  /**
   * The plan's model reaches the agent at spawn alone, by {@link modelArgs} or
   * the variables of its {@link keyRoute}, for an agent whose ACP model option
   * is a placeholder for the model its variables named (Kimi Code's
   * `__kimi_env_model__`): that option is neither set nor held. A start its
   * key route hands no key signs the agent in on its own, whose session
   * offers its own models, so the plan's is set over ACP as for any agent and
   * refused there when unknown; a start the route hands a key without a model
   * is refused where the route requires one ({@link AcpKeyRoute.modelRequired}),
   * never run on whatever the agent would pick.
   */
  modelAtSpawn?: boolean;
  /**
   * Extra top-level `_meta` fields for `session/new` and `session/resume`
   * (or `session/load`). Ordewell's instructions key, when
   * {@link instructions} is `meta`, stays the adapter's.
   */
  sessionMeta?(mcp: { name: string }): Record<string, unknown>;
  /**
   * The agent answers a resume from any folder and goes on in the one the
   * session was made in, whatever `cwd` it is given: its `session/list` is
   * asked first, and a session of another folder is not taken up. An agent
   * that refuses such a resume, or moves the session, needs none of it.
   */
  sessionKeepsFolder?: true;
  instructions: AcpInstructionsRoute;
  /**
   * Absent: the agent takes Ordewell's server in `session/new` and must
   * advertise `mcpCapabilities.http`. Present: it takes it from this settings
   * file, and needs no HTTP capability of the protocol's.
   */
  mcpConfig?: AcpMcpConfigRoute;
  /** Absent: the agent has no mode switch, so the adapter answers its requests per the mode. */
  mode?: AcpModeRoute;
  /** What the agent loads from a repository, handed instead to a planner and to a read-only task started outside it (ADR-0028). None when absent. */
  repoConfig?: RepoConfigReader;
  /**
   * Where the agent puts a turn's tokens when its prompt answer has no
   * `usage` of its own: under `key` in that answer's `_meta` (Grok Build),
   * read in ACP's token-usage shape. `after-answer`: the agent's one report
   * of the turn, its context meter, is a `usage_update` sent just after the
   * answer (Kimi Code), so the turn's end waits a moment for it. The
   * answer's own `usage` comes first; absent, only that is read.
   * `last-call`: that `usage` is of the turn's last model call alone (goose).
   */
  usage?: { from: 'meta'; key: string } | { from: 'after-answer' } | { from: 'last-call' };
  /** The agent leaves a turn's thoughts out of its `outputTokens`, though they are billed as output (Gemini CLI). */
  thoughtsApart?: true;
  /** What the agent says when a limit stops it (`RunnerConnector.limits`); every profile declares it or writes down why not. */
  limits: LimitMessages;
  usageLimitReset?(tail: string, now: Date): Date | null;
  promptCacheTtlMs?: number;
  /** Absent: writable tasks only. */
  roles?: AcpRoles;
  /** Applied on a planner's start and a read-only task's, on top of `args` and `env`; required by any role. */
  restricted?: AcpRestriction;
  /** Absent: the agent has no subagent or delegation tool of its own known to Ordewell. */
  delegation?: AcpDelegation;
  /**
   * The `_meta` of the answer to a permission request Ordewell refuses, from
   * the refusal's note, for an agent that ends its whole turn on a bare
   * refusal and goes on with the note it is handed here (Grok Build's
   * `followup_message`). ACP's answer carries an option and nothing else, so
   * absent, a refusal's note reaches no agent. Never on an allow or a cancel.
   */
  refusalMeta?(note: string): Record<string, unknown>;
  /**
   * What a person is told once of the agent that answered, read from
   * `initialize`'s `_meta`: for a command that may lead to another vendor's
   * build, where the manifest's own `firstUseNotice` cannot know it.
   */
  firstUse?(meta: Readonly<Record<string, unknown>> | null | undefined): FirstUseNotice | null;
  /**
   * Answers to the agent's own requests by method, for an agent that holds a
   * turn until the client replies to one (Cursor's `cursor/ask_question`).
   * Every other request is answered "method not found". A method in ACP's
   * client namespaces (`session/`, `fs/`, `terminal/`) is the adapter's: a
   * handler under one is never served (ADR-0060).
   */
  extensionRequests?: Readonly<Record<string, AcpExtensionHandler>>;
}

/** The profile's roles, once its file names and key route are checked too: all are refused at load, so a bad profile never ships. */
function checkedRoles(profile: AcpProfile): AcpRoles {
  checkFileNames(profile);
  checkKeyRoute(profile);
  return acpRoles(profile);
}

const NO_REPO_CONFIG: RepoConfigReader = { instructions: () => [], projectServers: () => NO_SERVERS };

/** The connector for the agent `profile` describes, for the connector table. */
export function acpConnector(profile: AcpProfile): RunnerConnector {
  return {
    create: (deps) => new AcpAdapter(deps, profile),
    plans: checkedRoles(profile).plans,
    // No ACP planner's own subagents are confirmed inside the envelope, so each start withholds them (ADR-0026).
    plannerAgents: { kind: 'none' },
    nativeShell: { kind: 'unchecked' },
    accountLimits: null,
    container: null,
    ordewellTools: acpOrdewellBinding(profile),
    repoConfig: profile.repoConfig ?? NO_REPO_CONFIG,
    ...(profile.attach === 'firstTurn' ? { attachesOnFirstTurn: true } : {}),
    limits: profile.limits,
    ...(profile.usageLimitReset ? { usageLimitReset: profile.usageLimitReset } : {}),
    ...(profile.promptCacheTtlMs !== undefined ? { promptCacheTtlMs: profile.promptCacheTtlMs } : {}),
    ...(profile.signInRoute ? { signInRoute: profile.signInRoute } : {}),
    ...(profile.minVersion ? { minVersion: profile.minVersion } : {}),
    keyGrant: acpKeyGrant(profile),
    ...(profile.keyRoute ? { handsKey: (env, model) => handedKey(profile.keyRoute!, env, model) !== null, keyEndpoint: (env) => handedKey(profile.keyRoute!, env)?.endpoint.baseUrl } : {}),
  };
}

/** An ACP agent's key grant: its route, else never, which every ACP agent without one signs in on its own. */
function acpKeyGrant(profile: AcpProfile): KeyGrant {
  return profile.keyRoute ? { kind: 'route', route: profile.keyRoute } : { kind: 'never', why: 'The agent signs in on its own; it has no key route.' };
}

/** The key the route hands a task started under `env` on `model`; a start it would refuse is handed none. */
function handedKey(route: AcpKeyRoute, env: Readonly<Record<string, string | undefined>>, model?: string): ReturnType<typeof grantKey> {
  try {
    return grantKey(route, { env, kind: 'task', ...(model ? { model } : {}) });
  } catch {
    return null;
  }
}
