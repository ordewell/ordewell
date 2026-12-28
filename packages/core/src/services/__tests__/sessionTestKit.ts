import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, vi, type Mock } from 'vitest';
import { createSession, type SaveSession, type Session, type SessionDeps, type SessionPlanner } from '../createSession';
import { RunnerRegistry } from '../../plugins/RunnerRegistry';
import { ModelResolver } from '../ModelResolver';
import type { ConversationRequest, ConversationTurn, IAiService } from '../AiService';
import type { PlannerToolHandler } from '../mcp';
import type { INotification } from '../../interfaces/INotification';
import type { IRunner } from '../../interfaces/IRunner';
import type { IFileSystem } from '../../interfaces/IFileSystem';
import type { SkillsService } from '../SkillsService';
import type { TaskOutputSource } from '../../interfaces/TaskOutputSource';
import type { IWorktreeIsolation } from '../../interfaces/IWorktreeIsolation';
import { MAX_TURNS_AT_ONCE, type PoolNode, type SlotPool } from '../SlotPool';
import { BufferedTaskOutputSource } from '../BufferedTaskOutputSource';
import { RUN_SETTINGS_DEFAULTS } from '../SettingsService';
import { flattenTasks, type Task } from '../../models/Task';
import type { TaskLogEvent } from '../../models/TaskLog';
import type { TaskLogFile, TaskLogLocation } from '../../utils/taskLogStore';

import { fakeConfig, FakeRunnerSession, removeDir } from '../../testing';

/**
 * A throwaway repository that holds nothing, not the checkout the suite runs
 * in: each task start and end walks the runner-configuration roots of its
 * workspace and of every level up to the repository's top (taskStartConfig), so
 * a checkout with a large `.claude` made every start cost a second. The empty
 * `.git` is what ends that walk here, and what a test that never runs git in
 * it needs of a repository.
 */
function throwawayWorkspace(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'ordewell-session-')));
  mkdirSync(join(dir, '.git', 'objects'), { recursive: true });
  mkdirSync(join(dir, '.git', 'refs'), { recursive: true });
  writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  afterAll(() => removeDir(dir).catch(() => undefined));
  return dir;
}

export const testWorkspace = throwawayWorkspace();

export { fakeConfig, FakeRunnerSession };

export function fakeNotification(): INotification {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), confirm: vi.fn().mockResolvedValue(undefined) };
}

export function fakeFs(): IFileSystem {
  const ok = { success: true, output: '', truncated: false };
  return {
    readFile: vi.fn().mockResolvedValue(ok),
    readFiles: vi.fn().mockResolvedValue(ok),
    glob: vi.fn().mockResolvedValue(ok),
    grep: vi.fn().mockResolvedValue(ok),
    findSymbol: vi.fn().mockResolvedValue(ok),
    listDir: vi.fn().mockResolvedValue(ok),
    bash: vi.fn().mockResolvedValue(ok),
    getWorkspaceRoot: vi.fn().mockReturnValue('/repo'),
  };
}

/** What lets a node's script run sealed, for a test that only watches what it was handed. */
export function sealingFs(): Pick<IFileSystem, 'canSeal' | 'taskShell'> {
  return {
    canSeal: async () => true,
    taskShell: () => ({ run: () => Promise.reject(new Error('a script runs through hold')), hold: () => Promise.reject(new Error('this test runs no script')), end: () => undefined }),
  };
}

export interface SessionOverrides {
  broadcast?: SessionDeps['broadcast'];
  spawnEnv?: SessionDeps['spawnEnv'];
  signIn?: SessionDeps['signIn'];
  choicesMade?: SessionDeps['choicesMade'];
  onNotice?: SessionDeps['onNotice'];
  config?: SessionDeps['config'];
  /** Supply a real adapter when a test needs the approval channel Session injects into it. */
  fsAdapter?: IFileSystem;
  settings?: SessionDeps['settings'];
  sessionId?: string;
  runner?: IRunner;
  /** What runs script tasks (ADR-0035); a real one, spawning processes, unless a test supplies one. */
  scriptRunner?: IRunner;
  /** Defaults to the built-in manifests; a test of a host-dependent catalog marks modes unavailable on its own. */
  registry?: RunnerRegistry;
  /** Fakes go through the constructor seam — Partial so a test only stubs the calls it expects. */
  aiService?: Partial<IAiService>;
  planner?: Partial<SessionPlanner>;
  modelResolver?: Pick<ModelResolver, 'modelsForRunners'> & Partial<Pick<ModelResolver, 'getCachedRunnerModels' | 'contextWindowFor' | 'maxOutputTokensFor' | 'warmPickerOptions'>>;
  skillsService?: Pick<SkillsService, 'findSkill'> & Partial<Pick<SkillsService, 'listSkills'>>;
  taskOutput?: TaskOutputSource;
  /** Defaults to git behind a config with isolation off, so no test runs git in the repo it runs in. */
  isolation?: IWorktreeIsolation;
  /** Defaults to {@link testWorkspace}; an end-to-end test points it at a temporary workspace. */
  workspaceRoot?: () => string;
  /**
   * Defaults to a fake that writes nothing, read back through {@link saves};
   * pass `saveSession` itself for a test that reads the store back.
   */
  saveSession?: SaveSession;
  /** Defaults to attempt files held in memory, so a structured run never writes into the repo the suite runs in. */
  openTaskLog?: SessionDeps['openTaskLog'];
  /** Defaults to none: a session saving through the fake store owns nothing on disk. */
  leaseHost?: SessionDeps['leaseHost'];
  onDeletedElsewhere?: SessionDeps['onDeletedElsewhere'];
  mcpServer?: SessionDeps['mcpServer'];
  /** A fake network for web reads (ADR-0027); the real transport, DNS, cache and search provider unless given. */
  web?: SessionDeps['web'];
  /** What runs the notify command (ADR-0053); a real process unless a test supplies one. */
  runNotifyCommand?: SessionDeps['runNotifyCommand'];
  /** The node the session is, below the root (ADR-0056); the root unless set. */
  child?: SessionDeps['child'];
  /** Where a child session sits (ADR-0055 D11): it saves and logs through the real store, under its root. */
  placement?: SessionDeps['placement'];
  execution?: SessionDeps['execution'];
  eventLog?: SessionDeps['eventLog'];
  notifications?: INotification;
  delegationOffered?: SessionDeps['delegationOffered'];
  onDelegationTold?: SessionDeps['onDelegationTold'];
  childDeps?: SessionDeps['childDeps'];
}

/** Task-log files that live in memory, numbered per task as the real store numbers them. */
export function memoryTaskLogs(): NonNullable<SessionDeps['openTaskLog']> & { files: Map<string, TaskLogEvent[][]> } {
  const files = new Map<string, TaskLogEvent[][]>();
  const open = (_location: TaskLogLocation, taskId: string, attempt?: number): TaskLogFile => {
    const attempts = files.get(taskId) ?? [];
    files.set(taskId, attempts);
    const events: TaskLogEvent[] = [];
    attempts.push(events);
    return { attempt: attempt ?? attempts.length, append: (batch) => { events.push(...batch); } };
  };
  return Object.assign(open, { files });
}

const saveFakes = new WeakMap<Session, Mock<SaveSession>>();

/** The persistence fake a {@link makeSession} session writes through, for a test that asserts what was saved. */
export function saves(session: Session): Mock<SaveSession> {
  const fake = saveFakes.get(session);
  if (!fake) throw new Error('This session was given its own saveSession; assert on that instead');
  return fake;
}

/** One planner turn: the tools it calls, as a harness planner would, and the text it opened with. */
export type PlannerTurn = (tools: PlannerToolHandler, text: string) => Promise<unknown>;

/** What a scripted turn returns to be played again at the next one: what it was to do could not be done yet. */
export const NOT_YET = Symbol('not yet');

/** A planner with no process: each of its turns calls the tools a harness planner would, in order. */
/** A scripted turn may answer as a turn does: a failure a planner reports, say. */
const isTurn = (said: unknown): said is ConversationTurn => typeof said === 'object' && said !== null && 'kind' in said;

export function scriptedPlanner(turns: PlannerTurn[]): { service: Partial<IAiService>; requests: ConversationRequest[]; asked: string[] } {
  const requests: ConversationRequest[] = [];
  const asked: string[] = [];
  let handler: PlannerToolHandler | undefined;
  const next = async (text: string): Promise<ConversationTurn> => {
    asked.push(text);
    const turn = turns.shift();
    const said = turn && handler ? await turn(handler, text) : undefined;
    if (turn && said === NOT_YET) turns.unshift(turn);
    return isTurn(said) ? said : { kind: 'message', text: 'Done with this turn.', researchLog: [] };
  };
  return {
    requests,
    asked,
    service: {
      hasActiveConversation: () => handler !== undefined,
      plannerToolsAttached: () => true,
      restart: () => undefined,
      startConversation: async (req) => {
        requests.push(req);
        handler = req.plannerTools?.handler;
        return next(req.initialMessage ?? req.goal);
      },
      continueConversation: (text) => next(text),
    },
  };
}

const made: Session[] = [];

/**
 * Call from `afterEach`, before a real repository goes. `destroy` returns with
 * git still running, and a `git worktree add` recreates `.ordewell` behind
 * `rmSync`, whose retries never list the directory again: ENOTEMPTY. A test
 * that ended, or failed, with its run at work is closed here as well.
 */
export async function closeSessions(): Promise<void> {
  await Promise.all(made.splice(0).map((session) => {
    session.destroy();
    return session.gone;
  }));
}

/** A Session over fully faked deps, built through the real composition root. */
/** What the turn a planner's call comes from has shown it of what waits (ADR-0029), for a test that makes the call with no turn behind it. */
export function showsWaits(session: Session): void {
  session['turns'].shown.sent(session['waitsNow']());
}

export function makeSession(overrides: SessionOverrides = {}): Session {
  const runner = overrides.runner ?? {
    spawn: vi.fn(async ({ taskId }: Parameters<IRunner['spawn']>[0]) => new FakeRunnerSession('s1', taskId)),
    stop: vi.fn(),
    stopAll: vi.fn(),
    activeCount: 0,
  } satisfies IRunner;

  const save = vi.fn<SaveSession>();
  const session = createSession({
    config: overrides.config ?? fakeConfig(),
    notifications: overrides.notifications ?? fakeNotification(),
    runner,
    scriptRunner: overrides.scriptRunner,
    registry: overrides.registry ?? new RunnerRegistry(),
    workspaceRoot: overrides.workspaceRoot ?? (() => testWorkspace),
    fsAdapter: overrides.fsAdapter ?? fakeFs(),
    broadcast: overrides.broadcast ?? vi.fn(),
    onNotice: overrides.onNotice,
    signIn: overrides.signIn,
    choicesMade: overrides.choicesMade,
    modelResolver: { getCachedRunnerModels: () => [], contextWindowFor: () => undefined, ...(overrides.modelResolver ?? { modelsForRunners: vi.fn().mockResolvedValue({}) }) } as ModelResolver,
    // No supervisor unless a test asks: the default, Watch, would take planner
    // turns that tests about other things never answer.
    settings: overrides.settings ?? (() => ({ run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off' } })),
    sessionId: overrides.sessionId,
    // Session drops a live conversation via reset() on fresh-plan and
    // plan-adoption boundaries — default it so partial fakes don't explode.
    // A real service keeps its methods on the prototype, where a spread would drop them.
    aiService: overrides.aiService
      ? ('reset' in overrides.aiService ? overrides.aiService as IAiService : ({ reset: vi.fn(), ...overrides.aiService } as IAiService))
      : undefined,
    planner: overrides.planner as SessionPlanner | undefined,
    skillsService: overrides.skillsService
      ? { listSkills: () => [], ...overrides.skillsService } as SkillsService
      : undefined,
    taskOutput: overrides.taskOutput ?? new BufferedTaskOutputSource(),
    isolation: overrides.isolation,
    saveSession: overrides.saveSession ?? (overrides.placement ? undefined : save),
    openTaskLog: overrides.openTaskLog ?? (overrides.placement ? undefined : memoryTaskLogs()),
    mcpServer: overrides.mcpServer,
    leaseHost: overrides.leaseHost,
    onDeletedElsewhere: overrides.onDeletedElsewhere,
    web: overrides.web,
    runNotifyCommand: overrides.runNotifyCommand,
    child: overrides.child,
    placement: overrides.placement,
    execution: overrides.execution,
    eventLog: overrides.eventLog,
    delegationOffered: overrides.delegationOffered,
    onDelegationTold: overrides.onDelegationTold,
    childDeps: overrides.childDeps,
    spawnEnv: overrides.spawnEnv,
  });
  if (!overrides.saveSession && !overrides.placement) saveFakes.set(session, save);
  made.push(session);
  return session;
}

/** One task by id, nested subtasks included — read through the public plan tree. */
export function taskOf(session: Pick<Session, 'planTasks'>, taskId: string): Readonly<Task> | undefined {
  return flattenTasks(session.planTasks).find((t) => t.id === taskId);
}

/**
 * Take every place the tree of `session` has for a subplanner's turn, as
 * siblings in long turns would, a place freed soon after included. `taken`
 * counts them; `free` ends one of those turns, and `freeAll` the rest.
 */
export function takeEveryTurn(session: Session): { taken: () => number; free: () => void; freeAll: () => void } {
  const pool = (session as unknown as { orchestrator: { slotPool: SlotPool } }).orchestrator.slotPool;
  const turns: (() => void)[] = [];
  const leaves: (() => void)[] = [];
  for (let i = 0; i < MAX_TURNS_AT_ONCE; i++) {
    const node: PoolNode = {
      tick: async () => undefined, asked: () => false, limitFound: () => undefined,
      openTurn: () => {
        const turn = pool.take(node, { role: 'planner' });
        if (!('refused' in turn)) turns.push(turn.free);
      },
    };
    leaves.push(pool.join(node));
    node.openTurn();
  }
  return {
    taken: () => turns.length,
    free: () => turns.shift()?.(),
    freeAll: () => {
      for (const leave of leaves) leave();
      for (const end of turns.splice(0)) end();
    },
  };
}
