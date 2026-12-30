import type { AgentEvent, AgentProcessDeps, AgentStartOptions, FirstUseNotice, TaskModeAgentAdapter } from './AgentAdapter';
import type { ApprovalDecision } from '../../interfaces/IApproval';
import { findRunnerCommand, type RunnerCommand, type RunnerModelRef } from '../../models/RunnerCommand';
import { StdioAgentAdapter, type SpawnSpec } from './StdioAgentAdapter';
import { JsonRpcError, JsonRpcPeer, METHOD_NOT_FOUND, type RpcMessage, type RpcResponse } from './jsonRpc';
import {
  ACP_ERROR,
  ACP_INITIALIZE_PARAMS,
  ACP_PROTOCOL_VERSION,
  initializeResponseSchema,
  isAuthRequired,
  listSessionsResponseSchema,
  newSessionResponseSchema,
  parseAcp,
  parseSessionUpdate,
  promptResponseSchema,
  requestPermissionRequestSchema,
  sessionNotificationSchema,
  setConfigOptionResponseSchema,
  tokenUsageSchema,
  type AcpConfigOption,
  type AcpInitializeResponse,
  type AcpPermissionOption,
  type AcpSessionState,
  type AcpTokenUsage,
  type AcpToolCall,
} from './acpSchema';
import { compactionBetween, endTurn, newTurn, outlivesItsCall, parentCall, reduceUpdate, subagentStillWorking, type AcpContextReading, type AcpTurn } from './acpEvents';
import { samePlace } from '../stateRoot';
import { taskCompactAtOf } from '../taskCompactWindow';
import { commandLineValue } from '../runnerArgValue';
import { acpOrdewellBinding } from './acpOrdewell';
import { currentValue, findOption, optionValues, type OptionRole } from './acpOptions';
import type { AcpAskedCall, AcpExtensionHandler, AcpProfile, AcpUntestedBuild } from './acpProfiles';
import { acpAsk, acpRoles, decideRestricted } from './acpRoles';
import { loopbackNoProxy } from './loopbackNoProxy';
import { checkKeyRoute, keyPinned, routeStart, signInModel, withDeclaredSizes, type AcpKeyGrant } from './acpKeyRoute';
import { PermissionLedger, type LedgerStance } from './permissionLedger';
import { readOnlyTask } from './plannerPermissions';
import { instructionsBlock, isRecord } from './repoConfig';
import { AgentRefusedStart, awaitAttach, listed, MCP_ATTACH_TIMEOUT_MS, SessionNotResumable, type AttachState } from './ordewellBinding';
import { settleWithin } from './settleWithin';
import { compareVersions } from '../../utils/version';
import { describeSignIn, RunnerSignedOutError, signInOf, TERMINAL_UI_SIGN_IN, type RunnerSignIn } from '../signInHint';
import { acpPrivateDir, checkFileNames, sameFile, type AcpPrivateDir } from './acpPrivateDir';
import { dirname } from 'path';
import { spawnedCommand } from '../../plugins/types';
import { taskCompletionContract, type McpClientConfig } from '../mcp';
import { TurnOutcome, type TurnError } from './turnOutcome';
import { declaredLimit, limitInReply } from './limitMessages';
import { UsageRecordBuilder } from './usageBuilder';
import type { RunnerSessionCost } from '../../models/Usage';
import { fileBase64, placeFiles, type TurnFile } from './turnFiles';
import { failedRestrictionCheck, identifyBuild } from './acpRestrictionCheck';

/** `env` less every variable any of `keys` sets. */
const except = (env: Record<string, string>, keys: Record<string, string>[]): Record<string, string> =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !keys.some((key) => Object.hasOwn(key, name))));

const DEFAULT_INIT_TIMEOUT_MS = 30_000;

const MODEL_COMMAND = 'model';
/** How long an answered turn waits for the meter an `after-answer` agent sends next; Kimi Code's came 0 to 50 ms after, in every recording. */
const ACP_TRAILING_USAGE_MS = 1_000;

/** Where a process finds its temp directory: POSIX's, then Windows's. */
const TEMP_DIR_VARIABLES = ['TMPDIR', 'TMP', 'TEMP'] as const;

/** The method prefixes ACP gives the client; a profile's extension request is never served under one. */
const ACP_CLIENT_NAMESPACES = ['session/', 'fs/', 'terminal/'] as const;

type PermissionOutcome = { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' };
const CANCELLED: PermissionOutcome = { outcome: 'cancelled' };

/** A refusal's note for an agent that is handed one, where whoever refused gave none. */
const REFUSED_NOTE = 'This call was refused.';

/**
 * The option kinds that carry each answer, most fitting first. An agent names
 * its options with ids of its own choosing, so only the kind says what one
 * does; the second kind keeps the answer's sense when the agent offers only
 * the other scope.
 */
const KINDS_FOR: Record<ApprovalDecision['decision'], readonly string[]> = {
  allow: ['allow_once', 'allow_always'],
  allowForTask: ['allow_always', 'allow_once'],
  deny: ['reject_once', 'reject_always'],
};

interface HeldRequest {
  id: string;
  options: readonly AcpPermissionOption[];
}

type Started = AgentStartOptions & { mcp: McpClientConfig };

/** One of the plan's settings for the session, by the role of the option that carries it. */
interface PlanSetting {
  role: OptionRole;
  value: string;
}

/**
 * A task runner that speaks the Agent Client Protocol (ACP v1) on stdio: one
 * adapter for every such agent, which differs from the next only by its
 * {@link AcpProfile}. Ordewell is the client and does no I/O for the agent —
 * no file system, no terminal — so the agent works in the worktree itself and
 * reaches Ordewell only through the MCP server `session/new` hands it, or
 * the profile's settings file names to it (ADR-0060, R4).
 *
 * A turn is one `session/prompt`, ended by its response alone: no update the
 * agent streams can end it, and no timer does. There is no steer (ADR-0023; ADR-0060, R8):
 * a message for a running task waits for the turn's end.
 */
/** How many pages of an agent's session list are read for the one session a resume names. */
const MAX_SESSION_PAGES = 50;

export class AcpAdapter extends StdioAgentAdapter implements TaskModeAgentAdapter {
  readonly holdsRules = true as const;
  readonly agentId: string;
  private readonly name: string;
  private readonly profile: AcpProfile;
  private readonly rpc = new JsonRpcPeer((payload) => this.writeLine(payload));
  private readonly binding: ReturnType<typeof acpOrdewellBinding>;
  private readonly ledger: PermissionLedger<HeldRequest>;
  /** Each request the agent waits on, by the ledger's id for it, with its own JSON-RPC id, the call it asks for and what settles its answer. */
  private readonly held = new Map<string, { rpcId: number | string; asked: AcpAskedCall; resolve(outcome: PermissionOutcome, meta?: Record<string, unknown>): void }>();
  private started: Started | null = null;
  private readonly costs: UsageRecordBuilder;
  /** What has been counted of the session's running cost; undefined while a resumed one has no count kept. */
  private countedUsd: number | undefined = 0;
  /** The agent states what its session costs, so its tokens are never priced as well. */
  private statesCost = false;
  /**
   * The plan's model as the plan names it, which says the route a profile
   * with a key route starts on: a `sign-in:` id runs on the agent's own
   * sign-in, under the agent's own id, which `started` holds.
   */
  private planModel: string | undefined;
  /**
   * A planner's start or a read-only task's: the profile's restricted
   * controls are on, and Ordewell answers every request the agent still
   * raises without a person (ADR-0026, ADR-0046; ADR-0060, R3).
   */
  private restricted = false;
  /**
   * The plan's model reached the agent at spawn alone, by the profile's model
   * arguments or the variables its key route handed (`AcpProfile.modelAtSpawn`),
   * so the session's model option is a stand-in, neither set nor held.
   */
  private modelAtSpawn = false;
  /**
   * The empty directory this process was started in instead of the worktree
   * (`AcpRestriction.privateCwd`), or null where it started in the worktree.
   * The worktree stays the start's for every decision.
   */
  private startDir: string | null = null;
  /** This process's key route moved the home its sessions are kept in, so none from an earlier process is there (`AcpKeyRoute.homeHoldsSessions`). */
  private sessionsElsewhere = false;
  /** What the agent's answer to `initialize` calls to be said once (`AcpProfile.firstUse`). */
  private terms: FirstUseNotice | null = null;
  /** The mode a restricted session settled in, which it may not leave; watched once the settings are applied. */
  private settledMode: { id: string | undefined } | null = null;
  /** Why this process may take no further turn: it left the mode its restricted start held, or a subagent outlived its call. */
  private failure: string | null = null;
  private turn: AcpTurn | null = null;
  /**
   * The turn's first report of each tool call, by id. An agent may name a
   * call more fully there than in its permission request for it (Copilot
   * says `ordewell-task_complete` in one, `task_complete` in the other), and
   * only the full name tells Ordewell's tool from another server's. Dropped as
   * the call ends: a model may give a later call the same id.
   */
  private reports = new Map<string, AcpToolCall>();
  /** Each call's kind as last reported this turn: an update may name it after the call was first seen. */
  private callKinds = new Map<string, string>();
  /**
   * This turn's calls the agent asked about, and those of them that were
   * Ordewell's tools. A read that asked was counted at its request (ADR-0068).
   */
  private askedCalls = new Set<string>();
  private ordewellCalls = new Set<string>();
  /**
   * The names this agent reports Ordewell's tools under, learnt from calls it
   * asked about: one it runs again without asking, under an `allow_always`,
   * is still Ordewell's and never counted as a read (ADR-0068, R4).
   */
  private readonly ordewellNames = new Set<string>();
  /** Whether this turn's `session/cancel` went out, and so how its answer ends it (ADR-0018 W1). */
  private readonly outcome = new TurnOutcome();
  /** Settles when the agent answers this turn's prompt: true with an answer, false when the process went first. */
  private turnAnswered: Promise<boolean> | null = null;
  private answerTurn: ((answered: boolean) => void) | null = null;
  /** The completion contract still owed to this process's first prompt, under the `prompt` route. */
  private preamble: string | null = null;
  /** The contract of an agent with no lasting place for it, which each compaction takes away again (ADR-0018 C3). */
  private promptContract: string | null = null;
  /** The agent says itself when it compacts (ACP's `compaction_update`), so its meter is not read for one too. */
  private saysCompactions = false;
  /** Compactions already announced, since each is updated under one id. */
  private readonly compactions = new Set<string>();
  /** The agent refused `session/new`, so it never got the server it would attach to. */
  private sessionRefused = false;
  /** What the agent said it can do at initialize; nothing until then. */
  private capabilities: NonNullable<AcpInitializeResponse['agentCapabilities']> = {};
  /** The session's complete option list as the agent last gave it. */
  private configOptions: AcpConfigOption[] = [];
  /** The session mode as the agent last reported it outside its option list, for an agent with `session/set_mode`. */
  private currentMode: string | undefined;
  /** The commands the agent last listed; `runner_loaded` goes out with the first list only. */
  private commandList: RunnerCommand[] = [];
  private commandsAnnounced = false;
  /** The model the session is on as far as Ordewell has been told, to tell a change from a repeat. */
  private heldModel: string | undefined;
  /** Whether this turn's message was a model command, which makes a model change in it the user's own. */
  private modelCommandSent = false;
  /** The session's own context as its meter last read in a turn, that a compaction falls from; null when nothing measured it on this model. */
  private context: AcpContextReading | null = null;
  /** Whether this turn's message was a command: a `/clear` or `/compact` the user asked for empties the context on purpose. */
  private commandTurn = false;
  /** An answered turn whose end waits for the meter the agent sends after its answer (`AcpProfile.usage`'s `after-answer`). */
  private trailing: { turn: AcpTurn; end: () => void; timer: ReturnType<typeof setTimeout> } | null = null;

  constructor(deps: AgentProcessDeps, profile: AcpProfile) {
    super(deps);
    this.profile = profile;
    this.agentId = profile.manifest.name;
    this.costs = new UsageRecordBuilder(this.agentId);
    this.name = profile.manifest.displayName ?? profile.manifest.name;
    this.binding = acpOrdewellBinding(profile);
    this.ledger = new PermissionLedger<HeldRequest>(
      (handle, decision) => this.choose(handle, decision),
      () => this.stance(),
    );
    // ACP's client namespaces are the adapter's alone, so a profile cannot make
    // it serve the file system or terminals it advertises it does not (ADR-0060).
    for (const [method, handler] of Object.entries(profile.extensionRequests ?? {})) {
      if (ACP_CLIENT_NAMESPACES.some((ns) => method.startsWith(ns))) continue;
      this.rpc.onRequest(method, (params) => this.onExtension(method, handler, params));
    }
    this.rpc.onRequest('session/request_permission', (params, request) => this.onPermission(params, request.id, request.cancelled));
    this.rpc.onNotification('session/update', (params) => this.onUpdate(params));
    for (const method of profile.delegation?.notices ?? []) {
      if (ACP_CLIENT_NAMESPACES.some((ns) => method.startsWith(ns))) continue;
      this.rpc.onNotification(method, () => {
        if (this.restricted) this.fail(`${this.name} started a subagent, which this start withholds`);
      });
    }
    void this.processEnded.then(() => {
      // Its exit ends a turn still waiting for the meter, as it ends any open one.
      this.dropTrailing();
      this.rpc.close('The agent exited.');
      this.cancelPermissions();
    });
  }

  override async start(opts: AgentStartOptions): Promise<void> {
    checkFileNames(this.profile);
    checkKeyRoute(this.profile);
    const roles = acpRoles(this.profile);
    const restricted = opts.kind === 'planner' || readOnlyTask(opts);
    if (opts.kind === 'planner' && !roles.plans) throw new Error(`${this.name} cannot plan in Ordewell: its profile claims no planner role.`);
    if (opts.kind === 'task' && restricted && !roles.readOnly) throw new Error(`${this.name} cannot run a read-only task in Ordewell: its profile claims no read-only role.`);
    if (!opts.mcp) throw new Error(`${this.name} cannot start without the Ordewell MCP server to carry its tools.`);
    // Read for every task, so a setting no harness can act on refuses the start here as on the others.
    const compactAt = opts.kind === 'task' ? taskCompactAtOf() : 'auto';
    if (typeof compactAt === 'number') {
      console.warn(`${this.name}: taskCompactAt ${compactAt} cannot be honoured: an ACP agent compacts its context on its own terms, and Ordewell has nothing to set it with.`);
    }
    const role = opts.kind === 'planner' ? 'plan' : 'run a read-only task';
    // A container starts its runner in the worktree, the one place this start must keep it out of (ADR-0028).
    if (restricted && this.profile.restricted?.privateCwd && this.deps.placement) {
      throw new Error(`${this.name} cannot ${role} in a container: there it would start in the worktree and run the repository's hooks.`);
    }
    // A placement copies only files the arguments name: a variable, a file's
    // naming another, or a config home would point at a path on this machine,
    // so the agent would start in the container without its controls (ADR-0060, R3).
    if (restricted && (this.profile.restricted?.files?.length || this.profile.restricted?.configDirs?.length) && this.deps.placement) {
      throw new Error(`${this.name} cannot ${role} in a container: the files that restrict it are on this machine, which the container does not see.`);
    }
    // A placement copies only files named in the arguments into the container;
    // the settings file's path goes in the environment, where it would name a
    // file the container does not have (ADR-0060, R4).
    if (this.profile.mcpConfig && this.deps.placement) {
      throw new Error(`${this.name} cannot run in a container: it takes Ordewell's MCP server from a settings file on this machine, which the container does not see.`);
    }
    const own = this.profile.keyRoute && opts.model !== undefined ? signInModel(opts.model) : null;
    this.started = { ...opts, ...(own !== null ? { model: own } : {}), mcp: opts.mcp };
    this.planModel = opts.model;
    this.restricted = restricted;
    // The token goes over stdin, not the environment, so the process is told it to keep out of messages.
    this.runner.withhold(...Object.values(opts.mcp.headers).flatMap((value) => [value, value.replace(/^Bearer\s+/i, '')]));
    await super.start(opts);
  }

  /**
   * An agent with a switch of its own was put in the plan's mode at spawn
   * (ADR-0001); one without is answered here as that mode would. A restricted
   * start is answered by its role's rules alone: a planner's open requests go
   * to its envelope, and a read-only task has nobody to ask.
   */
  private stance(): LedgerStance {
    const started = this.started;
    if (this.restricted && started) {
      return {
        role: started.kind === 'planner' ? 'planner' : 'task',
        autoApprove: false,
        // The ledger asks while the request is being held, so its call is here.
        decide: (request) => decideRestricted(this.held.get(request.id)!.asked, request.ask ?? { kind: 'other' }, started, this.profile),
      };
    }
    return { role: 'task', autoApprove: this.profile.mode === undefined && started?.kind === 'task' && started.flags.modeSettings.approvals === 'auto' };
  }

  /**
   * The command line carries the profile's switches and nothing of the task's
   * own: the token reaches the agent only in `session/new`, over stdin, or in
   * the owner-only settings file the profile's `mcpConfig` names, and the
   * instructions only by the profile's route, never as a file in the worktree
   * (ADR-0022, A5; ADR-0018, C2; ADR-0060, R4, R6). A restricted start adds the controls that
   * take the agent's own write and shell tools away, as flags or as files and
   * config homes in the private directory, none of which holds a secret
   * (ADR-0060, R3), and nothing of the mode's route: a planner has no mode,
   * and a task its token holds read-only may carry one that would put back
   * the approvals the controls take away.
   * The profile's provider credential is this spawn's alone (ADR-0060, R9):
   * a key route's comes with the agent's telemetry off and its endpoint
   * pinned, in the variables or the files the route hands, or not at all.
   */
  protected async spawnSpec(_opts: AgentStartOptions, workspace: Record<string, string>): Promise<SpawnSpec> {
    const started = this.requireStarted();
    const { credential, grant } = await this.routeStart(started, workspace);
    const { instructions, mode, restricted, mcpConfig, keyRoute } = this.profile;
    // A start the route hands no key signs the agent in on its own, whose
    // session offers its own models: the plan's is set over ACP, as for any
    // agent, and refused there when the agent does not know it.
    this.modelAtSpawn = this.profile.modelAtSpawn === true && (this.profile.modelArgs !== undefined || grant !== null);
    if (this.profile.modelAtSpawn && keyRoute?.modelRequired && grant && !this.profile.modelArgs && !started.model) {
      const work = started.kind === 'planner' ? 'plan' : 'run this task';
      throw new Error(`${this.name} takes its model only at spawn, with the provider key Ordewell hands it, so it cannot ${work} without a model: choose one for it.`);
    }
    const args = [
      ...this.profile.args,
      ...(this.restricted && restricted ? restricted.args : []),
      ...(started.kind === 'task' && !this.restricted && mode?.kind === 'args' ? mode.args(started.flags) : []),
      ...(started.model && this.profile.modelArgs ? this.profile.modelArgs(commandLineValue('model', started.model)) : []),
      ...(grant ? keyRoute?.telemetryOff.args ?? [] : []),
    ];
    const modeEnv = started.kind === 'task' && !this.restricted && mode?.kind === 'env' ? mode.env(started.flags) : {};
    const env: Record<string, string> = { ...this.profile.env, ...(this.restricted ? restricted?.env : {}), ...modeEnv, ...credential, ...grant?.env };
    // The agent reaches Ordewell's server on loopback, which a proxy of the user's must not carry.
    // A container is handed none of this host's variables but what its lease says (ADR-0059 L5).
    if (!this.deps.placement) Object.assign(env, loopbackNoProxy(started.mcp.url, { ...process.env, ...workspace, ...env }, this.deps.platform));
    const files: string[] = [];
    const startsOutside = this.restricted && restricted?.privateCwd === true;
    // A restricted file written to the same file as the route's is the one written: it renders the route's settings with its own.
    const restrictedFiles = (this.restricted && restricted?.files) || [];
    const routeFiles = (grant && keyRoute?.files) || [];
    const handed = [...routeFiles.filter((file) => !restrictedFiles.some((other) => sameFile(other.fileName, file.fileName))), ...restrictedFiles];
    const homes = [...new Set([...((grant && keyRoute?.configDirs) || []), ...((this.restricted && restricted?.configDirs) || [])])];
    const dir = startsOutside || handed.length || homes.length || instructions.kind === 'file' || mcpConfig ? this.ownPrivateDir() : null;
    // Rendered before anything is written, so a key that would go unpinned stops the start with nothing on disk.
    const routeEnv = { ...process.env, ...workspace };
    const rendered = dir ? handed.map((file) => ({ file, contents: grant ? file.render(dir.path, grant.endpoint, routeEnv) : file.render(dir.path) })) : [];
    if (grant && !keyPinned(grant, rendered.map(({ contents }) => contents))) {
      throw new Error(`${this.name}'s profile would hand it Ordewell's ${grant.endpoint.vendor} key without naming the endpoint it is for, so the agent was not started.`);
    }
    this.startDir = startsOutside ? dir?.path ?? null : null;
    this.sessionsElsewhere = Boolean(grant && keyRoute?.homeHoldsSessions);
    // The system's temp directory is shared by every process of the user's,
    // other attempts' instructions included, and an agent may read its own
    // temp directory without asking: Copilot does, whatever its flags say.
    if (this.startDir) for (const name of TEMP_DIR_VARIABLES) env[name] = this.startDir;
    if (dir) {
      for (const name of homes) env[name] = dir.subdir(name);
      for (const { file, contents } of rendered) {
        const path = dir.write(file.fileName, contents);
        if (file.pass && 'env' in file.pass) env[file.pass.env] = path;
        else if (file.pass) {
          args.push(file.pass.flag, path);
          files.push(path);
        }
      }
    }
    if (dir && mcpConfig) {
      const { name, url, headers } = started.mcp;
      env[mcpConfig.pass.env] = dir.write(mcpConfig.fileName, mcpConfig.render({ name, url, headers }));
    }
    const contract = this.instructions(started);
    if (dir && instructions.kind === 'file') {
      const path = dir.write(instructions.fileName, contract);
      if ('flag' in instructions.pass) {
        args.push(instructions.pass.flag, path);
        files.push(path);
      } else if (!('envDir' in instructions.pass)) {
        env[instructions.pass.env] = path;
      } else if (!this.startDir) {
        env[instructions.pass.envDir] = dirname(path);
      }
    }
    // Every process starts without the contract, a resumed one included, so
    // its first prompt carries it again.
    this.promptContract = instructions.kind === 'prompt' ? contract : null;
    this.preamble = this.promptContract;
    if (this.restricted && restricted?.untestedBuild) await this.refuseUntestedBuild(restricted.untestedBuild, started, env, credential ?? {}, grant?.env ?? {});
    if (this.restricted && restricted?.check && dir) await this.checkRestriction(restricted.check.args, started, dir.path, env, credential ?? {}, grant?.env ?? {});
    return { command: spawnedCommand(this.profile.manifest), args, env, ...(files.length ? { files } : {}), ...(this.startDir ? { cwd: this.startDir } : {}) };
  }

  /**
   * The profile's check of the files that restrict this start, run where the
   * agent will start, with every variable the start sets but the key's: a
   * check that does not pass refuses the start before the agent runs (ADR-0060, R3).
   */
  private async checkRestriction(args: readonly string[], started: Started, startIn: string, env: Record<string, string>, ...keys: Record<string, string>[]): Promise<void> {
    const withoutKeys = except(env, keys);
    const failed = await failedRestrictionCheck(this.deps, { cwd: started.cwd, startIn, command: spawnedCommand(this.profile.manifest), args, env: withoutKeys });
    if (failed === null) return;
    const work = started.kind === 'planner' ? 'plan' : 'run a read-only task';
    const shown = [spawnedCommand(this.profile.manifest), ...args].join(' ');
    throw new Error(`${this.name} cannot ${work}: \`${shown}\` refused the config that restricts it, which it would otherwise run without: ${failed}`);
  }

  /**
   * Refuses a restricted start whose command is a build its controls are not
   * shown to hold on, or cannot be told from one (ADR-0060, R3), asked where
   * the agent would start and with none of the key's variables.
   */
  private async refuseUntestedBuild(build: AcpUntestedBuild, started: Started, env: Record<string, string>, ...keys: Record<string, string>[]): Promise<void> {
    const run = { cwd: started.cwd, startIn: this.startDir ?? started.cwd, command: spawnedCommand(this.profile.manifest), env: except(env, keys) };
    const found = await identifyBuild(this.deps, build, run);
    if (found !== 'tested') throw this.untestedBuildError(build, started, found);
  }

  private untestedBuildError(build: AcpUntestedBuild, started: Started, found: 'untested' | 'unclear'): Error {
    const work = started.kind === 'planner' ? 'plan' : 'run a read-only task';
    return new Error(`${this.name} cannot ${work}: ${build.refusal(this.deps.platform ?? process.platform, found)}`);
  }

  /**
   * What the profile's route gives this spawn, read afresh for each so nothing
   * holds the secret past it and two attempts never share one: the agent's
   * own login from its store, as `credential`, or the key saved in Ordewell,
   * as `grant`, kept out of what the process says as the token is. A model
   * the route declares carries the sizes the key's catalog states. A
   * container is handed neither: a key of the user's does not cross into a
   * lease, which holds its own stand-in for one (ADR-0059 L7).
   */
  private async routeStart(started: Started, workspace: Record<string, string>): Promise<{ credential: Readonly<Record<string, string>> | null; grant: AcpKeyGrant | null }> {
    const route = this.profile.keyRoute;
    if (!route || this.deps.placement) return { credential: null, grant: null };
    const env = { ...process.env, ...workspace };
    // The worktree's own settings are read even where the session opens elsewhere: a restricted start's private directory holds none.
    const start = await routeStart(route, { env, kind: started.kind, cwd: started.cwd, ...(this.planModel ? { model: this.planModel } : {}) });
    if (!start) return { credential: null, grant: null };
    if ('own' in start) return { credential: start.own, grant: null };
    this.runner.withhold(start.grant.key);
    return { credential: null, grant: await withDeclaredSizes(route, start.grant, env, this.deps.fetch) };
  }

  /**
   * A directory of this process's own, owner-only, outside any repository,
   * removed when the process ends, and swept at a later start if Ordewell died
   * first. It holds what the agent is handed as files, so the contract and the
   * token never sit in the worktree; a process started in it loads the
   * contract as that directory's own instructions, which Copilot does with the
   * session, where a file in a directory it is only pointed at, it reads when
   * the model chooses to.
   */
  private ownPrivateDir(): AcpPrivateDir {
    const dir = acpPrivateDir();
    this.own('private-dir', dir.remove);
    return dir;
  }

  protected override async handshake(): Promise<void> {
    const started = this.requireStarted();
    await this.initialize();
    if (started.resumeSessionId) await this.resumeSession(started, started.resumeSessionId);
    else await this.newSession(started);

    await this.applySettings(started);
    this.heldModel = currentValue(findOption(this.configOptions, 'model'));
    if (this.restricted) this.settledMode = { id: this.modeNow() };
  }

  private modeNow(): string | undefined {
    return currentValue(findOption(this.configOptions, 'mode')) ?? this.currentMode;
  }

  /**
   * What a session's answer says of it, taken as it arrives. An update the
   * agent sent first is older and gives way; what the answer leaves out, an
   * update may still have said.
   */
  private takeSession(state: AcpSessionState): void {
    if (state.configOptions) this.configOptions = state.configOptions;
    if (state.modes) this.currentMode = state.modes.currentModeId;
  }

  /**
   * The plan's mode, model and effort, put on the session and then checked
   * against what the agent reports it is on (ADR-0018, B2): the plan is held,
   * or the attempt fails in words, and never silently runs on another. Each
   * change answers the complete list, and a later one can move an option set
   * before it (an effort that puts the model back), so every setting is held
   * to the list the agent ends on, not to the answer to its own change.
   */
  private async applySettings(started: Started): Promise<void> {
    const effort = started.kind === 'task' ? started.flags.effort : started.effort;
    // A restricted start is held in its profile's mode where it names one, not the plan's (ADR-0060, R3).
    const restrictedMode = this.restricted ? this.profile.restricted?.mode : undefined;
    const settings: PlanSetting[] = [
      ...(restrictedMode !== undefined ? [{ role: 'mode' as const, value: restrictedMode }]
        : started.kind === 'task' && this.profile.mode?.kind === 'session-mode' ? [{ role: 'mode' as const, value: started.flags.permissionMode }] : []),
      // A model the agent took at spawn alone has a placeholder for an option, which is neither set nor held.
      ...(started.model && !this.modelAtSpawn ? [{ role: 'model' as const, value: started.model }] : []),
      ...(effort ? [{ role: 'effort' as const, value: effort }] : []),
    ];
    const checked: PlanSetting[] = [];
    for (const setting of settings) {
      if (await this.putSetting(started, setting)) checked.push(setting);
    }
    for (const setting of checked) this.holdSetting(started, setting);
  }

  /**
   * Whether the agent can be held to the setting: an option is read back
   * from its list, and a mode taken by the older `session/set_mode` stands
   * until the agent reports another. A model given at spawn has only the
   * agent's word at spawn.
   */
  private async putSetting(started: Started, { role, value }: PlanSetting): Promise<boolean> {
    const option = findOption(this.configOptions, role);
    if (option) {
      await this.setOption(option.id, role, value);
      return true;
    }
    if (role === 'mode') {
      const set = await this.setupCall('session/set_mode', { sessionId: this.sessionId, modeId: value }, () => { this.currentMode = value; });
      if (!set.ok) throw new AgentRefusedStart(`${this.name} refused the mode "${value}": ${this.reason(set)}`);
      return true;
    }
    // A model given at spawn reached the agent already (Copilot).
    if (role === 'model' && this.profile.modelArgs) return false;
    const work = started.kind === 'planner' ? 'plan' : 'run this task';
    throw new Error(`${this.name} offers no ${role} setting, so it cannot ${work} on the ${role} "${value}".`);
  }

  /**
   * Another mode than the plan's fails the attempt. A model or an effort
   * where the agent ended up on another fails a task that may change
   * nothing; any other says so and carries on (ADR-0001: said, never
   * silently rewritten).
   */
  private holdSetting(started: Started, { role, value }: PlanSetting): void {
    const actual = role === 'mode' ? this.modeNow() : currentValue(findOption(this.configOptions, role));
    if (actual === value) return;
    const was = `${this.name} did not take the ${role} "${value}": it is on "${actual ?? (role === 'mode' ? 'no mode' : 'none')}".`;
    if (role === 'mode' || (started.kind === 'task' && this.restricted)) throw new Error(was);
    this.announce(role === 'model'
      ? { type: 'model_drifted', from: { model: value }, to: { model: actual ?? 'unknown' } }
      : { type: 'command_output', text: was });
  }

  /**
   * `session/set_config_option` answers the complete list, which replaces the
   * one held: setting one option can add or drop another. An unknown id or
   * value is the agent's invalid-params error, said as what it means.
   */
  private async setOption(configId: string, role: OptionRole, value: string): Promise<void> {
    const response = await this.setupCall('session/set_config_option', { sessionId: this.sessionId, configId, value }, (result) => {
      const parsed = parseAcp(setConfigOptionResponseSchema, result);
      if (!parsed.ok) throw new Error(`${this.name} answered a ${role} change in a shape Ordewell cannot read: ${parsed.error}`);
      this.configOptions = parsed.value.configOptions;
    });
    if (!response.ok) {
      throw new AgentRefusedStart(response.code === ACP_ERROR.invalidParams
        ? `${this.name} does not know the ${role} "${value}" (or its setting "${configId}"): ${this.reason(response)}`
        : `${this.name} refused the ${role} "${value}": ${this.reason(response)}`);
    }
  }

  /**
   * Ordewell's server as the session is given it: on a resume and a load too,
   * since the agent keeps none of a session's servers between processes. ACP
   * has a client check `mcpCapabilities.http` before it hands an HTTP server,
   * so an agent that takes its server from a settings file and advertises no
   * HTTP is given none here (ADR-0060, R4).
   *
   * ACP's `mcpServers` only adds servers: it cannot switch off one of the
   * agent's own, so the user's `ordewell mcp` (ADR-0083 S4.3) is not disabled
   * here. Copilot hands its stdio servers only PATH and a few platform
   * variables, and Qwen asks nothing about a server the user trusts, so their
   * profiles switch the key off with a flag instead;
   * Cursor hands a short list, so the config docs/mcp.md gives it forwards
   * the runner marker `runnerEnv` sets (S4.1). The daemon's ancestor check
   * (S4.2) stands behind them.
   */
  private sessionParams(started: Started): Record<string, unknown> {
    const { mcp } = started;
    const takesHttp = this.capabilities.mcpCapabilities?.http === true;
    return {
      cwd: this.sessionCwd(started),
      mcpServers: takesHttp ? [{ type: 'http', name: mcp.name, url: mcp.url, headers: Object.entries(mcp.headers).map(([name, value]) => ({ name, value })) }] : [],
    };
  }

  /** Where the agent runs, and so where a relative path it names is read from. */
  private sessionCwd(started: Started): string {
    return this.deps.placement?.cwd ?? this.startDir ?? started.cwd;
  }

  /** A fresh process has not been told the contract, whether its session is new or resumed. */
  private sessionMeta(started: Started): Record<string, unknown> {
    const { instructions } = this.profile;
    const meta = {
      ...(this.profile.sessionMeta?.(started.mcp) ?? {}),
      ...(instructions.kind === 'meta' ? { [instructions.key]: this.instructions(started) } : {}),
    };
    return Object.keys(meta).length === 0 ? {} : { _meta: meta };
  }

  private async newSession(started: Started): Promise<void> {
    const opened = await this.setupCall('session/new', {
      ...this.sessionParams(started),
      ...this.sessionMeta(started),
    }, (result) => {
      const session = parseAcp(newSessionResponseSchema, result);
      if (!session.ok || !session.value.sessionId) throw new Error(`${this.name} opened a session without an id Ordewell can read.`);
      // Set here, so the next line's update is told from another session's.
      this.sessionId = session.value.sessionId;
      this.takeSession(session.value);
    });
    if (!opened.ok) {
      this.sessionRefused = true;
      throw isAuthRequired(opened) ? this.signedOutError() : new AgentRefusedStart(`${this.name} could not open a session: ${this.reason(opened)}`);
    }
  }

  /**
   * Put the agent back in front of the session that did the work. A refused
   * resume is an error, never a fresh session in its place, which needs the
   * task's own prompt: its caller starts it with that (K1).
   */
  private async resumeSession(started: Started, id: string): Promise<void> {
    const { sessionCapabilities, loadSession } = this.capabilities;
    const method = sessionCapabilities?.resume ? 'session/resume' : loadSession ? 'session/load' : null;
    if (!method) throw new SessionNotResumable(`${this.name} could not resume session ${id}: it offers neither session/resume nor session/load.`);
    if (this.sessionsElsewhere) {
      throw new SessionNotResumable(`${this.name} could not resume session ${id}: on the key Ordewell hands it, it keeps its sessions in a home of each process's own, gone with the process that made it.`);
    }
    if (this.profile.sessionKeepsFolder && sessionCapabilities?.list) await this.holdFolder(id, this.sessionCwd(started));
    this.sessionId = id;
    // With no count kept, the session's first figure only sets the baseline: it holds turns counted before.
    this.countedUsd = started.resumeCost?.sessionId === id ? started.resumeCost.usd : undefined;
    const resumed = await this.setupCall(method, {
      sessionId: id,
      ...this.sessionParams(started),
      ...this.sessionMeta(started),
    }, (result) => {
      const session = parseAcp(newSessionResponseSchema, result);
      if (!session.ok) throw new Error(`${this.name} resumed session ${id} in a shape Ordewell cannot read: ${session.error}`);
      this.takeSession(session.value);
    });
    if (!resumed.ok) {
      this.sessionRefused = true;
      throw isAuthRequired(resumed) ? this.signedOutError() : new SessionNotResumable(`${this.name} could not resume session ${id}: ${this.reason(resumed)}`);
    }
  }

  /** Refuse a session its agent says is another folder's; one it does not list, or gives no folder, is not doubted. */
  private async holdFolder(id: string, cwd: string): Promise<void> {
    let cursor: string | undefined;
    // A bound, for an agent whose pages never end: past it the session counts as one it does not list.
    for (let page = 0; page < MAX_SESSION_PAGES; page++) {
      let next: string | undefined;
      await this.setupCall('session/list', { ...(cursor !== undefined ? { cursor } : {}) }, (result) => {
        const listed = parseAcp(listSessionsResponseSchema, result);
        if (!listed.ok) return;
        const found = listed.value.sessions.find((s) => s.sessionId === id);
        if (!found) next = listed.value.nextCursor || undefined;
        else if (found.cwd && !samePlace(found.cwd, cwd)) throw new SessionNotResumable(`${this.name} could not resume session ${id}: it belongs to another folder.`);
      });
      if (next === undefined || next === cursor) return;
      cursor = next;
    }
  }

  /**
   * The client judges the answer itself: agents answer version 1 even when
   * asked for another, so only the number they give back counts. Sign-in
   * methods are read and never used — signing in is the user's, in the
   * agent's own terminal.
   */
  private async initialize(): Promise<void> {
    const answered = await this.setupCall('initialize', { ...ACP_INITIALIZE_PARAMS });
    if (!answered.ok) throw isAuthRequired(answered) ? this.signedOutError() : new Error(`${this.name} could not start: ${this.reason(answered)}`);
    const parsed = parseAcp(initializeResponseSchema, answered.result);
    if (!parsed.ok) throw new Error(`${this.name} answered initialize in a shape Ordewell cannot read: ${parsed.error}`);
    const { protocolVersion, agentCapabilities, agentInfo } = parsed.value;
    this.capabilities = agentCapabilities ?? {};
    if (protocolVersion !== ACP_PROTOCOL_VERSION) {
      throw new Error(`${this.name} speaks ACP version ${protocolVersion}; Ordewell speaks version ${ACP_PROTOCOL_VERSION}.`);
    }
    const { minVersion, version: source = { from: 'agentInfo' } } = this.profile;
    if (minVersion !== undefined && source.from !== 'cli') {
      const said = source.from === 'meta' ? parsed.value._meta?.[source.key] : agentInfo?.version;
      const version = typeof said === 'string' ? said : undefined;
      if (version === undefined) throw new Error(`${this.name} did not say its version; Ordewell needs ${minVersion} or later.`);
      if (compareVersions(version, minVersion) < 0) throw new Error(`${this.name} ${version} is older than Ordewell needs (${minVersion} or later).`);
    }
    // The command may have been updated or switched since it was asked, or lead elsewhere with other arguments.
    const untested = this.restricted ? this.profile.restricted?.untestedBuild : undefined;
    if (untested && !untested.testedAnswer(parsed.value._meta)) throw this.untestedBuildError(untested, this.requireStarted(), 'untested');
    this.terms = this.profile.firstUse?.(parsed.value._meta) ?? null;
    // Without HTTP the agent could reach Ordewell only through a local bridge
    // process carrying the token, which Ordewell does not run, unless it reads
    // the server from a settings file of its own (ADR-0060, R4).
    if (!this.profile.mcpConfig && !agentCapabilities?.mcpCapabilities?.http) {
      throw new Error(`${this.name} cannot take Ordewell's tools over HTTP, so it cannot run tasks or plan here.`);
    }
  }

  /**
   * A setup request, bounded by the profile's timeout and by the process: an
   * agent that hangs at start fails the start instead of the attempt waiting
   * forever. A reply after the timeout is still taken and discarded.
   *
   * `take` reads what an accepted answer says of the session on the line that
   * carried it, and fails the call by throwing. Taken any later, it would
   * overwrite an update the agent sent after it, on the next line of the same
   * chunk, with the older state.
   */
  private async setupCall(method: string, params: Record<string, unknown>, take?: (result: Record<string, unknown>) => void): Promise<RpcResponse> {
    const timeoutMs = this.profile.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS;
    const response = await new Promise<RpcResponse>((resolve, reject) => this.rpc.send(method, params, (answer) => {
      try {
        if (answer.ok) take?.(answer.result);
        resolve(answer);
      } catch (error) {
        reject(error);
      }
    }, { timeoutMs }));
    if (response.ok) return response;
    if (response.timedOut) throw new Error(`${this.name} did not answer ${method} within ${timeoutMs} ms.`);
    if (response.closed) throw new Error(this.runner.withStderrTail(`${this.name} exited before it answered ${method}.`));
    return response;
  }

  /** What the agent gave as its refusal's reason, which can quote the settings or environment it was started with. */
  private reason(response: { message?: string; details?: string }): string {
    const said = [response.message, response.details].filter(Boolean).join(': ');
    return said ? this.runner.redact(said) : 'no reason given';
  }

  /**
   * Worded in the terminal's syntax, as the daemon words what it says; the
   * headless CLI re-words it (ADR-0052).
   */
  private signedOut(): string {
    return describeSignIn(this.signIn(), TERMINAL_UI_SIGN_IN);
  }

  /** A refused start as the shared type, so a host records it without reading its words (#49 F2). */
  private signedOutError(): RunnerSignedOutError {
    return new RunnerSignedOutError(this.signIn(), this.signedOut());
  }

  private signIn(): RunnerSignIn {
    return signInOf(this.profile.manifest, this.profile.signInRoute);
  }

  /**
   * What the process is told before its first prompt. A planner gets its
   * system prompt and where its tools are, all from its planner token
   * (ADR-0022); a task gets the completion contract, and a read-only task
   * also that Ordewell's tools are its only shell and web (ADR-0046). One
   * started in a private directory is first told where the workspace is,
   * since its relative paths now name that empty directory.
   */
  private instructions(started: Started): string {
    const where = this.startDir ? `The workspace is \`${started.cwd}\`, not the directory you start in: name its files by their full path there.` : null;
    const search = this.restricted ? this.profile.restricted?.toolSearch : undefined;
    const ending = this.binding.toolName(started.kind === 'planner' ? 'submit_plan' : 'task_complete');
    const deferred = search ? `Your Ordewell tools are deferred: call \`${search}\` to load each one, \`${ending}\` included, before you call it.` : null;
    // A planner's contract lists every tool by that name already.
    const named = this.profile.namesTools && started.kind === 'task' && ending !== 'task_complete'
      ? `Ordewell's tools come from the \`${started.mcp.name}\` MCP server, and you call each by its full name there: \`task_complete\` below is \`${ending}\`.`
      : null;
    return [where, deferred, named, this.contract(started)].filter(Boolean).join('\n\n');
  }

  private contract(started: Started): string {
    const { toolName } = this.binding;
    if (started.kind === 'planner') {
      const { hidden = [], extraTools } = started.mcp;
      const tools = this.binding.toolNames('planner', hidden, extraTools);
      const web = [
        ...(hidden.includes('fetch') ? [] : [`read web pages with \`${toolName('fetch')}\``]),
        ...(hidden.includes('web_search') ? [] : [`search the web with \`${toolName('web_search')}\``]),
      ];
      return [
        started.systemPrompt,
        [
          `Your Ordewell tools come from the \`${started.mcp.name}\` MCP server: ${listed(tools.map((name) => `\`${name}\``))}.`,
          `Your own file edits, shell and web tools are off in this session: run commands with \`${toolName('run_command')}\`${web.length ? `, ${listed(web)}` : ''}.`,
        ].join(' '),
      ].join('\n\n');
    }
    const contract = taskCompletionContract(started.kind === 'task' ? started : {});
    if (!this.restricted) return contract;
    const note = `This task is read-only: your own file edits, shell and web tools are off. Read files, search the repository and run tests with \`${toolName('run_command')}\`, read web pages with \`${toolName('fetch')}\` and search the web with \`${toolName('web_search')}\`.`;
    // Started outside its worktree, the agent loads none of the repository's
    // instruction files itself, so they follow as text. A planner's are in
    // its system prompt already (ADR-0028).
    const repository = this.startDir ? instructionsBlock(this.profile.repoConfig?.instructions(started.cwd) ?? [], 'in this read-only task') : '';
    return [note, contract, repository].filter(Boolean).join('\n\n');
  }

  private requireStarted(): Started {
    if (!this.started) throw new Error(`${this.name} has not been started.`);
    return this.started;
  }

  /** A process that left its restricted mode takes no further turn: the error is said again, since the first may have had no turn to reach. */
  override async send(message: string, onEvent: (event: AgentEvent) => void, signal?: AbortSignal, onActivity?: () => void, files?: readonly TurnFile[]): Promise<void> {
    if (this.failure !== null) {
      onEvent({ type: 'error', message: this.failure });
      return;
    }
    await super.send(message, onEvent, signal, onActivity, files);
  }

  /**
   * An image goes as an ACP `image` block only to an agent whose
   * `promptCapabilities.image` says it takes one; every other file is named
   * by its path in the text, which every agent takes.
   */
  protected turnPayload(message: string, files?: readonly TurnFile[]): string {
    const started = this.requireStarted();
    this.turn = newTurn({ source: this.agentId, ...(started.model ? { model: started.model } : {}), ...(this.profile.thoughtsApart ? { thoughtsApart: true } : {}), ...(this.profile.usage?.from === 'last-call' ? { lastCallOnly: true } : {}) });
    this.reports = new Map();
    this.callKinds = new Map();
    this.askedCalls = new Set();
    this.ordewellCalls = new Set();
    this.outcome.open();
    this.noteModelCommand(message);
    this.commandTurn = this.isCommand(message);
    this.turnAnswered = new Promise<boolean>((resolve) => { this.answerTurn = resolve; });
    const takesImages = this.capabilities.promptCapabilities?.image === true;
    const placed = placeFiles(message, files, (file) => {
      const data = takesImages && file.kind === 'image' ? fileBase64(file) : undefined;
      return data === undefined ? undefined : { type: 'image', mimeType: file.mime, data };
    });
    // A command is one only at the start of its prompt, so what is owed waits for the next message.
    const preamble = this.commandTurn ? null : this.preamble;
    const text = preamble ? `${preamble}\n\n${placed.text}` : placed.text;
    if (preamble) this.preamble = null;
    const prompt = [...placed.parts, ...(text !== '' || placed.parts.length === 0 ? [{ type: 'text', text }] : [])];
    return this.rpc.frame('session/prompt', { sessionId: this.sessionId, prompt }, (response) => this.promptAnswered(response));
  }

  /**
   * The turn's one end. Whatever the agent still had open is over with it, so
   * every request it was waiting on is cancelled before the end is shown.
   */
  private promptAnswered(response: RpcResponse): void {
    const turn = this.turn;
    const answered = this.answerTurn;
    this.turn = null;
    this.answerTurn = null;
    this.modelCommandSent = false;
    // The process ending is reported by the base class, with its last words.
    if (!response.ok && response.closed) {
      answered?.(false);
      return;
    }
    this.cancelPermissions();
    if (turn && response.ok && this.profile.usage?.from === 'after-answer' && !this.outcome.requested) {
      // Ended when the meter arrives, or once it has had its moment.
      const end = () => {
        this.dropTrailing();
        this.endAnswered(turn, response, answered);
      };
      this.trailing = { turn, end, timer: setTimeout(end, ACP_TRAILING_USAGE_MS) };
      return;
    }
    this.endAnswered(turn, response, answered);
  }

  /**
   * The session's cost so far, as ACP defines it, so a turn's is what it grew
   * by: told as it comes, since an agent that is stopped or dies says no more.
   * It never lowers, and one replayed outside a turn is kept for the next.
   */
  private noteCost(cost: { amount?: number; currency?: string } | null | undefined): void {
    // A cost of nothing cannot tell a free model from one the agent has no price for.
    if (typeof cost?.amount !== 'number' || cost.amount <= 0 || (cost.currency ?? 'USD').toUpperCase() !== 'USD') return;
    this.statesCost = true;
    this.countedUsd ??= cost.amount;
    if (!this.turn && !this.trailing) return;
    const record = this.costs.cost({ amount: cost.amount - this.countedUsd, kind: 'estimate', ...(this.started?.model ? { model: this.started.model } : {}) });
    if (!record) return;
    this.countedUsd = cost.amount;
    this.announce({ type: 'usage', record });
  }

  sessionCost(): RunnerSessionCost | null {
    return this.statesCost && this.sessionId !== null && this.countedUsd !== undefined ? { sessionId: this.sessionId, usd: this.countedUsd, modelUsd: {} } : null;
  }

  /** Forgets the turn waiting for its meter, which then ends some other way or not at all. */
  private dropTrailing(): void {
    if (this.trailing) clearTimeout(this.trailing.timer);
    this.trailing = null;
  }

  private endAnswered(turn: AcpTurn | null, response: RpcResponse, answered: ((answered: boolean) => void) | null): void {
    if (turn) {
      if (response.ok) {
        const parsed = parseAcp(promptResponseSchema, response.result);
        const { stopReason, usage } = parsed.ok
          ? { stopReason: parsed.value.stopReason, usage: parsed.value.usage ?? this.metaUsage(parsed.value._meta) }
          : { stopReason: { unreadable: parsed.error }, usage: undefined };
        const background = this.restricted && !this.outcome.requested && subagentStillWorking(turn);
        const refused = stopReason === 'end_turn' && !this.outcome.requested ? this.limitEnding(turn) : null;
        for (const event of endTurn(turn, stopReason, usage, this.outcome, this.statesCost)) {
          if (event.type !== 'turn_end') this.announce(event);
          else if (!background) this.announce(refused ? { type: 'error', ...refused } : event);
        }
        if (background) this.failBackgroundSubagent();
      } else if (this.outcome.requested) {
        // Some agents answer a cancelled prompt with an error rather than a
        // `cancelled` stop: it is still the interrupt we asked for.
        for (const event of endTurn(turn, 'cancelled', undefined, this.outcome)) this.announce(event);
      } else {
        // Read before the code: an agent whose vendor answers a used-up plan with a 403 reports a missing sign-in (Kimi Code).
        const failure = this.limited(`${this.name} could not run the turn: ${this.reason(response)}`);
        this.announce(this.outcome.settle('completed', isAuthRequired(response) && failure.usageLimit === undefined ? { message: this.signedOut() } : failure));
      }
    }
    answered?.(true);
  }

  /** A failure in the agent's words, with what its profile says they mean for a limit. */
  private limited(message: string): TurnError {
    const usageLimit = declaredLimit(this.profile, message, new Date());
    return usageLimit === undefined ? { message } : { message, usageLimit };
  }

  /** The failure of a turn the agent called completed though its reply ends with its own limit notice, or null. */
  private limitEnding(turn: AcpTurn): TurnError | null {
    // A call after the message closed its run: the agent went on, so the message was no ending.
    const said = turn.messageOpen ? limitInReply(this.profile.limits, turn.messages.at(-1)?.text ?? '') : null;
    return said === null ? null : this.limited(`${this.name} ended the turn: ${said}`);
  }

  /** The turn's tokens where the profile says the agent puts them in the answer's `_meta`; nothing it cannot read. */
  private metaUsage(meta: Record<string, unknown> | null | undefined): AcpTokenUsage | undefined {
    const source = this.profile.usage;
    if (source?.from !== 'meta' || !meta) return undefined;
    const usage = parseAcp(tokenUsageSchema, meta[source.key]);
    return usage.ok ? usage.value : undefined;
  }

  /**
   * What an update says of the session is kept whenever it arrives; its words
   * belong to a turn, and one outside a turn is not shown, since presenting
   * it in the next turn would pass it off as the answer to its message.
   */
  private onUpdate(params: Record<string, unknown>): void {
    const notification = parseAcp(sessionNotificationSchema, params);
    if (!notification.ok) return;
    // An agent can serve several sessions on one connection; another's
    // updates are none of this task's. Before the session has an id there is
    // nothing to compare with, and nothing of this task's to receive yet.
    if (this.sessionId !== null && notification.value.sessionId !== this.sessionId) return;
    const update = parseSessionUpdate(notification.value.update);
    if (update.sessionUpdate === 'available_commands_update') {
      this.noteCommands(update.availableCommands);
      return;
    }
    if (update.sessionUpdate === 'config_option_update') {
      this.noteOptions(update.configOptions);
      const option = findOption(update.configOptions, 'mode');
      if (option) this.holdSettledMode(currentValue(option));
      return;
    }
    if (update.sessionUpdate === 'current_mode_update') {
      this.currentMode = update.currentModeId;
      this.holdSettledMode(update.currentModeId);
      return;
    }
    if (this.restricted && outlivesItsCall(this.turn, update)) {
      this.failBackgroundSubagent();
      return;
    }
    if (this.restricted && this.profile.restricted?.ordewellToolsOnly && (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')) {
      const foreign = this.foreignTool(update);
      if (foreign !== null) {
        this.fail(`${this.name} reported a call of its own tool "${foreign}", which this start does not register`);
        return;
      }
    }
    if (update.sessionUpdate === 'usage_update' && parentCall(update) === undefined) this.noteCost(update.cost);
    if (update.sessionUpdate === 'compaction_update') {
      if ((this.turn || this.trailing) && parentCall(update) === undefined) this.noteCompaction(update);
      return;
    }
    const trailing = this.trailing;
    if (trailing && update.sessionUpdate === 'usage_update' && parentCall(update) === undefined) {
      this.noteContext({ used: update.used, size: update.size });
      for (const event of reduceUpdate(trailing.turn, update).events) this.announce(event);
      trailing.end();
      return;
    }
    if (this.turn) {
      if (update.sessionUpdate === 'tool_call' && !this.reports.has(update.toolCallId)) this.reports.set(update.toolCallId, update);
      if (update.sessionUpdate === 'tool_call_update' && (update.status === 'completed' || update.status === 'failed')) this.reports.delete(update.toolCallId);
      if ((update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') && update.kind) this.callKinds.set(update.toolCallId, update.kind);
      if (update.sessionUpdate === 'usage_update' && parentCall(update) === undefined) this.noteContext({ used: update.used, size: update.size });
      const step = reduceUpdate(this.turn, update);
      this.turn = step.turn;
      for (const event of step.events) this.announce(this.markUnaskedRead(event));
      return;
    }
    console.debug(`[acp] ${this.agentId}: dropped an update (${update.sessionUpdate === 'unknown' ? update.kind ?? 'nameless' : update.sessionUpdate}) outside a turn`);
  }

  /**
   * A planner's read or search the agent ran without asking, which its own
   * policy let through: in the directory it was started in, or under an
   * `allow_always` it offered in place of `allow_once`. Nothing was asked, so
   * nothing could refuse it, and the read limit counts it from its result
   * (ADR-0068). A subagent's call, an Ordewell tool and a failed read are not
   * the planner's own reads.
   */
  private markUnaskedRead(event: AgentEvent): AgentEvent {
    if (event.type !== 'tool_result') return event;
    if (this.ordewellCalls.has(event.id)) this.ordewellNames.add(event.name);
    if (this.started?.kind !== 'planner' || !event.success || event.subagentId !== undefined || this.askedCalls.has(event.id)) return event;
    const kind = this.callKinds.get(event.id);
    if ((kind !== 'read' && kind !== 'search') || this.ordewellNames.has(event.name)) return event;
    return { ...event, unaskedRead: true };
  }

  /**
   * A restricted session that moves to another mode may have moved to one
   * that writes, so the attempt ends here rather than trusting the agent to
   * keep refusing (ADR-0046). The error goes out before the process does, so
   * an open turn ends on it.
   */
  private holdSettledMode(now: string | undefined): void {
    const settled = this.settledMode;
    if (!settled || now === settled.id) return;
    this.fail(`${this.name} left the mode it was started in ("${settled.id ?? 'none'}" to "${now ?? 'none'}")`);
  }

  /**
   * The tool a report names that is not Ordewell's, on a start that registers
   * Ordewell's alone (\`AcpRestriction.ordewellToolsOnly\`), or null. A call's
   * first report must name its tool; a later one that renames it must name
   * one of Ordewell's too.
   */
  private foreignTool(update: AcpToolCall): string | null {
    const title = typeof update.title === 'string' && update.title ? update.title : null;
    if (title === null) return update.sessionUpdate === 'tool_call' ? 'unnamed' : null;
    return this.profile.ordewellTool?.({ request: update }) ? null : title;
  }

  /**
   * A restricted start's subagent works within its turn or not at all
   * (ADR-0026): one still working once the call that started it is over, or
   * once the turn is answered, would read, call and report where no turn's
   * ledger sees it. Ending the process ends it.
   */
  private failBackgroundSubagent(): void {
    this.fail(`${this.name} started a subagent that worked on after the call that started it was over, outside Ordewell's view`);
  }

  private fail(what: string): void {
    if (this.failure !== null) return;
    this.failure = `${what}, so this ${this.started?.kind === 'planner' ? 'planner session' : 'read-only task'} cannot go on.`;
    this.announce({ type: 'error', message: this.failure });
    this.dispose();
  }

  /**
   * Whether a message is one of the agent's own commands (a `/clear` that
   * empties the context is no compaction). Once the agent has listed them,
   * only a listed name is; before, any slash and a name, but not a path such
   * as `/tmp/build.log`, which an ordinary message may start with.
   */
  private isCommand(message: string): boolean {
    const name = /^\/([^\s/]+)(?=\s|$)/.exec(message)?.[1];
    if (name === undefined) return false;
    return this.commandList.length === 0 || this.commandList.some((command) => command.name === name);
  }

  private noteCommands(listed: ReadonlyArray<{ name: string; description: string; input?: { hint: string } | null }>): void {
    this.commandList = listed.map(({ name, description, input }): RunnerCommand => ({
      name,
      description,
      ...(input ? { argumentHint: input.hint } : {}),
      kind: 'command',
    }));
    if (this.commandsAnnounced) return;
    this.commandsAnnounced = true;
    this.announce({ type: 'runner_loaded', commands: this.commands(), mcpServers: [] });
  }

  /**
   * `config_option_update` carries the complete list, replacing the one held.
   * A model that differs from the one Ordewell knew is the user's own choice
   * when their message in this turn was a model command, and drift when
   * nobody asked (#106).
   */
  private noteOptions(next: AcpConfigOption[]): void {
    this.configOptions = next;
    const model = findOption(next, 'model');
    const now = currentValue(model);
    const before = this.heldModel;
    this.heldModel = now ?? before;
    if (now === undefined || before === undefined || now === before) return;
    // Another model's context is measured afresh: a fall to it is no compaction.
    this.context = null;
    const from = this.modelRef(before, model);
    const to = this.modelRef(now, model);
    const effort = currentValue(findOption(next, 'effort'));
    this.announce(this.modelCommandSent
      ? { type: 'model_switched', from, to, ...(effort !== undefined ? { effort } : {}) }
      : { type: 'model_drifted', from, to });
  }

  /**
   * An agent that does not say when it compacts shows it only as its meter
   * falling, so the fall is announced as one (ADR-0018 W1) and the runner is reminded of its
   * brief as on every other harness. Only readings in a turn count: those a
   * `session/load` replays measure the history, not the context resumed.
   */
  private noteContext(reading: AcpContextReading): void {
    const compaction = this.saysCompactions ? null : compactionBetween(this.context, reading, this.commandTurn ? 'manual' : 'auto');
    this.context = reading;
    if (compaction) this.compacted(compaction);
  }

  /** The agent's own word for a compaction, once it is done (ACP's `session.compaction`). */
  private noteCompaction({ compactionId, status }: { compactionId: string; status: string }): void {
    this.saysCompactions = true;
    if (status !== 'completed' || this.compactions.has(compactionId)) return;
    this.compactions.add(compactionId);
    // Its next reading is the compacted context's own, not a fall from this one.
    this.context = null;
    this.compacted({ type: 'compaction', trigger: this.commandTurn ? 'manual' : 'auto' });
  }

  private compacted(event: AgentEvent): void {
    this.preamble = this.promptContract;
    this.announce(event);
  }

  private modelRef(model: string, option: AcpConfigOption | undefined): RunnerModelRef {
    const label = option ? optionValues(option).find((value) => value.value === model)?.name : undefined;
    return { model, ...(label !== undefined ? { label } : {}) };
  }

  /** The agent runs a message that starts with a command as that command, however the surface sent it. */
  private noteModelCommand(message: string): void {
    const [, name] = /^\/(\S+)/.exec(message) ?? [];
    this.modelCommandSent = name !== undefined && (findRunnerCommand(this.commandList, name)?.name ?? name) === MODEL_COMMAND;
  }

  firstUse(): FirstUseNotice | null { return this.terms; }

  commands(): RunnerCommand[] { return this.commandList.map((command) => ({ ...command })); }

  /** ACP has no call for a command: the agent runs one when it is the prompt's text. */
  async invokeCommand(name: string, args: string, onEvent: (event: AgentEvent) => void, signal?: AbortSignal): Promise<void> {
    const command = findRunnerCommand(this.commandList, name);
    if (!command) {
      onEvent({ type: 'error', message: `${this.name} did not report command /${name}.` });
      return;
    }
    await this.send(`/${command.name}${args.trim() ? ` ${args.trim()}` : ''}`, onEvent, signal);
  }

  protected handleLine(line: string): void {
    const message = StdioAgentAdapter.parse<RpcMessage>(line);
    if (message) this.rpc.dispatch(message, (event) => this.announce(event));
  }

  /**
   * A request is answered once: by the ledger (an Ordewell tool, the mode, or
   * a person), by a cancel, or by the agent withdrawing it. Until then the
   * agent waits on the returned promise.
   */
  private onPermission(params: Record<string, unknown>, rpcId: number | string, cancelled: AbortSignal): Promise<Record<string, unknown>> | JsonRpcError {
    const parsed = parseAcp(requestPermissionRequestSchema, params);
    if (!parsed.ok) return new JsonRpcError(ACP_ERROR.invalidParams, `Ordewell cannot read this permission request: ${parsed.error}`);
    const { toolCall, options } = parsed.value;
    // A request that crossed this turn's session/cancel was pending when the
    // agent read it: ACP has the client answer it `cancelled`, never ask anyone.
    if (this.outcome.requested && this.turn) return Promise.resolve({ outcome: CANCELLED });
    const id = String(rpcId);
    const report = this.reports.get(toolCall.toolCallId);
    const ordewell = this.binding.isOrdewellAsk(report ? { request: toolCall, report } : { request: toolCall });
    this.askedCalls.add(toolCall.toolCallId);
    if (ordewell) this.ordewellCalls.add(toolCall.toolCallId);
    // The request says what is asked; the turn's report fills in what it leaves out.
    const call: AcpToolCall = {
      ...toolCall,
      kind: toolCall.kind ?? report?.kind,
      locations: toolCall.locations ?? report?.locations,
      rawInput: toolCall.rawInput ?? report?.rawInput,
    };
    return new Promise((resolve) => {
      this.held.set(id, { rpcId, asked: { request: call, ...(report ? { report } : {}) }, resolve: (outcome, meta) => resolve({ outcome, ...(meta ? { _meta: meta } : {}) }) });
      cancelled.addEventListener('abort', () => {
        if (!this.settle(id, CANCELLED)) return;
        this.ledger.withdraw(id, (event) => this.announce(event));
      }, { once: true });
      // An agent whose request carries the call's id alone (DeepSeek Harness)
      // is named and shown to the person by the turn's report of the call.
      const input = call.rawInput;
      const title = toolCall.title ?? report?.title ?? undefined;
      this.ledger.raise({
        id,
        name: title ?? call.kind ?? 'tool',
        detail: title ?? '',
        ...(typeof input === 'object' && input !== null && !Array.isArray(input) ? { input: input as Record<string, unknown> } : {}),
        toolUseId: toolCall.toolCallId,
        ...(this.restricted ? { ask: acpAsk(call, { profile: this.profile, cwd: this.sessionCwd(this.requireStarted()), ...(report ? { report } : {}) }) } : {}),
        // By exact name only: a near miss is anyone's tool (ADR-0022, S3; ADR-0060, R7).
        ordewell,
      }, { id, options }, (event) => this.announce(event));
    });
  }

  /**
   * One of the agent's own requests, answered by the profile on the line that
   * carried it. A handler that cannot read the request, or throws, leaves it
   * "method not found", as if there were no handler: the agent already copes
   * with that, where an internal error might end its turn (ADR-0060).
   */
  private onExtension(method: string, handler: AcpExtensionHandler, params: unknown): Record<string, unknown> | JsonRpcError {
    const started = this.started;
    let answer: unknown;
    try {
      answer = started ? handler(params, { kind: started.kind, restricted: this.restricted }) : undefined;
    } catch (error) {
      console.debug(`[acp] ${this.agentId}: the handler for ${method} threw: ${error instanceof Error ? error.message : String(error)}`);
    }
    return isRecord(answer) ? answer : new JsonRpcError(METHOD_NOT_FOUND, `Method not found: ${method}`);
  }

  /**
   * ACP's answer carries an option, not a note: a denial's reason reaches the
   * agent only in the `_meta` its profile names (`refusalMeta`).
   */
  private choose(handle: HeldRequest, decision: ApprovalDecision): void {
    const option = KINDS_FOR[decision.decision]
      .map((kind) => handle.options.find((candidate) => candidate.kind === kind))
      .find((candidate) => candidate !== undefined);
    if (!option) {
      this.settle(handle.id, CANCELLED);
      return;
    }
    const meta = decision.decision === 'deny' ? this.profile.refusalMeta?.(decision.note || REFUSED_NOTE) : undefined;
    this.settle(handle.id, { outcome: 'selected', optionId: option.optionId }, meta);
  }

  private settle(id: string, outcome: PermissionOutcome, meta?: Record<string, unknown>): boolean {
    const request = this.held.get(id);
    if (!request) return false;
    this.held.delete(id);
    request.resolve(outcome, meta);
    return true;
  }

  /** ACP requires a client that cancels a turn to answer every request of it `cancelled`. */
  private cancelPermissions(): void {
    for (const id of [...this.held.keys()]) this.settle(id, CANCELLED);
    this.ledger.endTurn((event) => this.announce(event));
  }

  /**
   * `session/cancel`, then the turn's own end: true once the agent answers the
   * prompt, false when it does not within `timeoutMs` or the process ends.
   */
  async interrupt(timeoutMs: number): Promise<boolean> {
    // The agent has answered already: its turn ends as it answered, without the meter.
    if (this.trailing) {
      this.trailing.end();
      return true;
    }
    if (!this.process || this.exited || !this.turn || !this.turnAnswered) return false;
    this.outcome.request();
    this.rpc.notify('session/cancel', { sessionId: this.sessionId });
    this.cancelPermissions();
    return settleWithin(this.turnAnswered, { timeoutMs, onTimeout: () => false, ended: this.processEnded, onEnded: () => false });
  }

  answerPermission(id: string, decision: ApprovalDecision): boolean {
    return this.process ? this.ledger.answer(id, decision) : false;
  }

  /**
   * ACP reports no MCP status, so the server's first-contact record is the
   * evidence (ADR-0022, S2; ADR-0060, R5): connected once the token was used, failed when the
   * agent refused the session or exited first, pending while it has not.
   *
   * An agent attaching on its first turn that has not used the token by the
   * time its session is open is checked by that turn instead: connected only
   * by a use the server recorded before the turn's end was read, so a use
   * after it counts for nothing. With no turn to send it cannot attach.
   */
  async mcpAttached(sendFirstTurn?: () => Promise<unknown>): Promise<AttachState> {
    const contact = this.started?.mcp.contact;
    if (!contact || this.sessionRefused || !this.process) return 'failed';
    const used = () => contact.whenContacted().then((ok): AttachState => (ok ? 'connected' : 'failed'));
    const timeoutMs = this.profile.attachTimeoutMs ?? MCP_ATTACH_TIMEOUT_MS;
    if (this.profile.attach !== 'firstTurn' || contact.contacted()) return awaitAttach(used, timeoutMs, 0, this.processEnded);
    if (!sendFirstTurn) return 'failed';
    const turnEnded = sendFirstTurn().then((): AttachState => (contact.contacted() ? 'connected' : 'pending'));
    return settleWithin(Promise.race([used(), turnEnded]), {
      timeoutMs,
      onTimeout: (): AttachState => 'pending',
      ended: this.processEnded,
      onEnded: (): AttachState => 'failed',
    });
  }

  override dispose(): void {
    if (this.isDisposed) return;
    this.dropTrailing();
    // Answered on the wire now: the process goes with this call, before a
    // promise-settled answer could be written.
    for (const { rpcId } of this.held.values()) this.rpc.respond(rpcId, { outcome: CANCELLED });
    this.held.clear();
    this.ledger.endTurn((event) => this.announce(event));
    this.answerTurn?.(false);
    this.answerTurn = null;
    // Best effort: the process goes with this call, so the agent may not read it,
    // and nothing waits for its answer.
    if (this.sessionId && this.capabilities.sessionCapabilities?.close) this.rpc.send('session/close', { sessionId: this.sessionId });
    this.rpc.close('The adapter was disposed.');
    super.dispose();
  }
}
