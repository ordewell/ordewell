import type { IConfig } from './interfaces/IConfig';
import type { IFileSystem, ToolOutcome } from './interfaces/IFileSystem';
import type { InvokedCommand, IRunnerSession, QueuedTaskMessage, ScriptExit, StructuredEvent, StructuredTurnEnd, TaskMessageFrom } from './interfaces/IRunner';
import type { RunnerCommand } from './models/RunnerCommand';
import type { RunnerSessionCost } from './models/Usage';
import type { HandoffCommit } from './models/Handoff';
import type { ApprovalDecision } from './interfaces/IApproval';
import type { CheckpointAnswer, TaskCompleteArgs } from './services/mcp/tools';
import type {
  IsolationAvailability,
  IsolationHandoff,
  IsolationMergeBlock,
  IsolationMergeResult,
  IsolationOutcome,
  IsolationPruneResult,
  IsolationRemoval,
  IsolationRevertResult,
  IsolationRun,
  IsolationTaskRecord,
  IntegrationDisposal,
  LandedWork,
  PreparedTask,
  PrepareIntent,
  IWorktreeIsolation,
  RepairEvidence,
  RevertCommand,
  RevertWatch,
  SetupFailure,
  TakeInWatch,
  TookIn,
  TreeSnapshot,
} from './interfaces/IWorktreeIsolation';
import { DEFAULT_RUNNERS, type Task } from './models/Task';
import { GUARANTEES, refuseUnproven, type ExecutionBackend, type Guarantee, type GuaranteeReport, type LeaseRecord, type LeaseRepo, type LeaseRequest, type LeaseSpec, type OpenLease, type ReservedLease, type RunnerPlacement } from './services/executionLease';
import type { EventStore } from './services/eventStore';
import { isWithin, type NodePath, type TreeEvent, type TreeFact } from './models/TreeEvent';
import { handoffOf, integrationBranchFor, noRemoval, SELF_REPO } from './services/isolationRecord';
import { forgetReverted, freshLedger, landedReposOf, landedTaskOf, recordLanding } from './services/LandingLedger';
import type { SeaModule } from './utils/seaRuntime';
import { glued } from './conversation/promptHold';

export { homeEnv, patient, pathWithFake, removeDir, setEnv, unusedPort, writeStandIn } from './testEnv';
// The Noise vector checker, which scripts/noise-vectors.mjs runs under Electron too.
export { checkOrdewellNoiseRefusal, checkOrdewellNoiseTranscript, checkPublishedNoiseVector } from './remote/noise/vectors';
export type { OrdewellNoiseRefusal, OrdewellNoiseTranscript, PublishedNoiseVector } from './remote/noise/vectors';
export { forgetOrdewellEnv } from './utils/ordewellEnv';
export { InMemoryPlannerChoiceStore } from './services/inMemoryPlannerChoice';

/**
 * An in-memory `node:sea` for the standalone binary, holding what its build
 * embeds: `runtime/manifest.json` naming `version` and every file, and each
 * file under `runtime/<path>`. Hand it as `{ sea }` to whatever takes `SeaDeps`.
 */
export function fakeSea(version: string, files: Record<string, string> = {}): SeaModule {
  const assets = new Map<string, string>([
    ['runtime/manifest.json', JSON.stringify({ version, files: Object.keys(files) })],
    ...Object.entries(files).map(([file, content]): [string, string] => [`runtime/${file}`, content]),
  ]);
  function getAsset(key: string): ArrayBuffer;
  function getAsset(key: string, encoding: string): string;
  function getAsset(key: string, encoding?: string): ArrayBuffer | string {
    const content = assets.get(key);
    // node:sea throws for a key the build did not embed.
    if (content === undefined) throw new Error(`no asset ${key}`);
    if (encoding) return content;
    const bytes = Buffer.from(content, 'utf8');
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  }
  return { isSea: () => true, getAsset };
}

/**
 * Let an already-queued promise chain run to its next await before asserting,
 * without a wall-clock sleep. For a chain whose length is not known, drain the
 * microtask queue repeatedly. Only helps a chain that does not wait on a timer.
 */
export async function flushMicrotasks(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

export function fakeConfig(overrides: Partial<IConfig> = {}): IConfig {
  return {
    aiProvider: 'openrouter',
    apiKey: 'sk-test',
    planningModel: 'test-model',
    enabledRunners: [...DEFAULT_RUNNERS],
    maxParallelSessions: 3,
    traces: { enabled: false, port: 4318, path: '/v1/traces' },
    researchEnabled: false,
    researchMaxSteps: 10,
    researchMaxFileSize: 100_000,
    openAiBaseUrl: 'https://api.openai.com/v1',
    openAiApiKey: '',
    openrouterKey: '',
    geminiKey: '',
    openaiCompatibleBaseUrl: '',
    openaiCompatibleApiKey: '',
    orchestratorModel: '',
    researchSubagentModel: '',
    geminiModel: '',
    autonomousMode: true,
    // Off so an orchestrator built without an injected isolation never runs
    // real git against whatever repository the tests happen to run in.
    worktreeIsolation: false,
    workspaceRepos: [],
    worktreeLinks: [],
    // Off so a scripted conflict stays a conflict unless a test opts into repairing it.
    conflictRepairAttempts: 0,
    approvalMode: 'ask',
    approvalPreApproved: [],
    // Off so a test that is not about the allowlist sees every prompt it raises.
    approvalDefaults: false,
    effectAllowlist: [],
    notifyCommand: [],
    webReadBudget: 40,
    plannerNativeShell: false,
    setProviderModelLists: () => {},
    getProviderBaseUrl: () => '',
    // Every vendor holds a key, so no planner turn is refused for want of one
    // unless a test takes it away.
    getProviderApiKey: () => 'sk-test',
    ...overrides,
  };
}

const EMPTY_OUTCOME: ToolOutcome = { success: false, output: '', truncated: false };

/**
 * A complete {@link IFileSystem} stub. Lives here rather than in each package's
 * test folder so adding a tool to the interface is one edit, not one per suite.
 */
export function fakeFileSystem(overrides: Partial<IFileSystem> = {}): IFileSystem {
  return {
    readFile: async () => EMPTY_OUTCOME,
    readFiles: async () => EMPTY_OUTCOME,
    glob: async () => EMPTY_OUTCOME,
    grep: async () => EMPTY_OUTCOME,
    findSymbol: async () => EMPTY_OUTCOME,
    listDir: async () => EMPTY_OUTCOME,
    bash: async () => EMPTY_OUTCOME,
    getWorkspaceRoot: () => '/workspace',
    ...overrides,
  };
}

export class FakeRunnerSession implements IRunnerSession {
  private outputCbs: Array<(text: string) => void> = [];
  private exitCbs: Array<(code: number) => void> = [];
  output = '';
  written: string[] = [];
  killed = false;

  state: 'working' | 'idle' = 'working';
  messages: QueuedTaskMessage[] = [];
  /** Every message a turn was started with, in order. */
  delivered: string[] = [];
  /** The ones of {@link delivered} Ordewell sent: the completion reminder (ADR-0018, W1). */
  fromOrdewell: string[] = [];
  interrupts = 0;
  /** Where Ordewell set this runner to compact; unset, as for a runner it sets no window for. */
  compactWindowTokens?: number;
  /** Where it starts compacting, when that is not the usual buffer under the window. */
  compactStartTokens?: number;
  private messageCount = 0;
  private turnEndCbs: Array<(reason: StructuredTurnEnd) => void> = [];
  private eventCbs: Array<(event: StructuredEvent) => void> = [];
  private completeCbs: Array<(report: TaskCompleteArgs) => void> = [];
  private checkpointHandler: ((question: string, signal: AbortSignal) => Promise<CheckpointAnswer>) | null = null;

  constructor(public id = 's1', public taskId = 't1', public sessionId: string | null = 'native-1') {}

  /** `stop()` was asked for: the runner winds its turn down, still reporting, until {@link emitExit}. */
  stopped = false;
  private markGone!: () => void;
  private readonly gone = new Promise<void>((resolve) => { this.markGone = resolve; });

  onOutput(cb: (text: string) => void): void { this.outputCbs.push(cb); }
  onExit(cb: (code: number) => void): void { this.exitCbs.push(cb); }
  kill(): void { this.killed = true; }
  stop(): Promise<void> {
    this.stopped = true;
    return this.gone;
  }
  getOutput(): string { return this.output; }

  emitOutput(text: string): void {
    this.output += text;
    for (const cb of this.outputCbs) cb(text);
  }
  emitExit(code: number): void {
    for (const cb of this.exitCbs) cb(code);
    this.markGone();
  }
  /** What the runner was reminded of after a compaction, and whether it was held for the next message (ADR-0018 C3). */
  reminders: { text: string; hold: boolean }[] = [];
  holdsRules?: boolean;
  tellsCompactions?: boolean;
  remind(text: string, { hold = false }: { hold?: boolean } = {}): void {
    this.reminders.push({ text, hold });
    if (!hold) this.sendMessage(text, 'ordewell');
  }

  write(text: string): void {
    this.written.push(text);
    const message = text.trim();
    if (message) this.sendMessage(message);
  }

  turnState(): 'working' | 'idle' { return this.state; }
  onTurnEnd(cb: (reason: StructuredTurnEnd) => void): void { this.turnEndCbs.push(cb); }
  onEvent(cb: (event: StructuredEvent) => void): void { this.eventCbs.push(cb); }
  onTaskComplete(cb: (report: TaskCompleteArgs) => void): void { this.completeCbs.push(cb); }
  /**
   * The runner calls `task_complete`, as `StructuredSession` relays it. Here it
   * is published at once; a test that needs the real session's turn-end
   * ordering drives `StructuredSession` itself.
   */
  reportComplete(report: TaskCompleteArgs): void {
    for (const cb of this.completeCbs) cb(report);
  }
  onToolCheckpoint(handler: (question: string, signal: AbortSignal) => Promise<CheckpointAnswer>): void { this.checkpointHandler = handler; }
  private scriptExitCbs: Array<(exit: ScriptExit) => void> = [];
  onScriptExit(cb: (exit: ScriptExit) => void): void { this.scriptExitCbs.push(cb); }
  /** A script task's body ended, as `ScriptSession` hands it on (ADR-0035). */
  reportScriptExit(exit: ScriptExit): void {
    for (const cb of this.scriptExitCbs) cb(exit);
  }
  /** The runner calls `checkpoint`, as `StructuredSession` relays it; settles with the answer. */
  callCheckpoint(question: string, signal: AbortSignal = new AbortController().signal): Promise<CheckpointAnswer> {
    if (!this.checkpointHandler) throw new Error('no checkpoint handler attached');
    return this.checkpointHandler(question, signal);
  }
  sendMessage(text: string, from?: TaskMessageFrom): string {
    this.messageCount += 1;
    const id = `msg-${this.messageCount}`;
    if (this.state === 'idle') this.deliver(text, from);
    else this.messages.push({ id, text, ...(from ? { from } : {}) });
    return id;
  }
  /**
   * Interrupts, and the turn that replaces the interrupted one opens with the
   * forced message, what the person queued glued ahead of it (ADR-0023, F1).
   */
  forceSend(text: string): string {
    if (this.state === 'idle') return this.sendMessage(text);
    this.messageCount += 1;
    const id = `msg-${this.messageCount}`;
    const held = this.takeGluable();
    this.putForced({ id, text: glued([...held.map((m) => m.text), text]), forced: true });
    void this.interrupt();
    return id;
  }
  forceSendQueued(id: string): boolean {
    const message = this.messages.find((m) => m.id === id);
    if (!message) return false;
    if (message.forced) return true;
    if (this.gluable(message)) {
      this.putForced({ ...message, text: glued(this.takeGluable().map((m) => m.text)), forced: true });
    } else {
      this.messages = this.messages.filter((m) => m !== message);
      this.putForced({ ...message, forced: true });
    }
    if (this.state === 'working') void this.interrupt();
    return true;
  }
  private readonly commandIds = new Set<string>();
  /** The person's own queued message, which a force send or a turn's end glues (ADR-0023, F1). */
  private gluable(message: QueuedTaskMessage): boolean {
    return !message.forced && !message.handedOver && !message.from && !this.commandIds.has(message.id);
  }
  private takeGluable(): QueuedTaskMessage[] {
    const taken = this.messages.filter((m) => this.gluable(m));
    this.messages = this.messages.filter((m) => !this.gluable(m));
    return taken;
  }
  private putForced(message: QueuedTaskMessage): void {
    const at = this.messages.findIndex((m) => !m.forced);
    this.messages.splice(at < 0 ? this.messages.length : at, 0, message);
  }
  removeQueued(id: string): boolean {
    const before = this.messages.length;
    this.messages = this.messages.filter((m) => m.id !== id);
    return this.messages.length < before;
  }
  queued(): QueuedTaskMessage[] { return this.messages.map((m) => ({ ...m })); }
  async interrupt(): Promise<void> {
    this.interrupts += 1;
    if (this.state === 'working') this.emitTurnEnd('interrupted');
  }
  nativeSessionId(): string | null { return this.sessionId; }
  /** The environment its process was spawned with, for a sign-in failure to be judged under; none by default. */
  spawnedEnv?: () => NodeJS.ProcessEnv | undefined;
  /** What `sessionCost()` reports: the runner's running cost as counted, null while unknown. */
  cost: RunnerSessionCost | null = null;
  sessionCost(): RunnerSessionCost | null { return this.cost; }

  /** What `commands()` reports: the runner's own commands (#66). */
  runnerCommands: RunnerCommand[] = [];
  /** Every runner command invoked, in order. */
  invoked: InvokedCommand[] = [];
  commands(): RunnerCommand[] { return [...this.runnerCommands]; }
  /** Runs it as a message that starts with it, which is what a runner reads. */
  invokeCommand(name: string, args = ''): string {
    this.invoked.push({ name, ...(args.trim() ? { args: args.trim() } : {}) });
    const id = this.sendMessage(args.trim() ? `/${name} ${args.trim()}` : `/${name}`);
    this.commandIds.add(id);
    return id;
  }

  /** Every answer this session was given, in order. */
  answers: Array<{ id: string; decision: ApprovalDecision }> = [];
  private readonly openPermissions = new Set<string>();

  /** The runner asks to use a tool, as `StructuredSession` announces it. */
  requestPermission(id: string, name: string, input: Record<string, unknown>, suggestions: unknown[] = []): void {
    this.openPermissions.add(id);
    this.emitEvent({ type: 'permission_request', id, name, detail: JSON.stringify(input), input, suggestions });
  }
  /** The runner gives up on a request, as an interrupt makes it. */
  withdrawPermission(id: string): void {
    if (this.openPermissions.delete(id)) this.emitEvent({ type: 'permission_withdrawn', id });
  }
  answerPermission(id: string, decision: ApprovalDecision): boolean {
    if (!this.openPermissions.delete(id)) return false;
    this.answers.push({ id, decision });
    this.emitEvent({ type: 'permission_decided', id, decision });
    return true;
  }

  emitEvent(event: StructuredEvent): void {
    for (const cb of this.eventCbs) cb(event);
  }
  /** The runner reads a queued message inside the running turn, as `StructuredSession` reports it (ADR-0023). */
  deliverMidTurn(id: string): void {
    const message = this.messages.find((m) => m.id === id);
    if (!message) return;
    this.messages = this.messages.filter((m) => m !== message);
    this.emitEvent({ type: 'message_delivered', messageId: id, text: message.text, ...(message.from ? { from: message.from } : {}) });
  }
  /**
   * The turn ends without a `task_complete` call, and so does the turn the
   * completion reminder opens if one was sent (ADR-0018, W1): the task waits for input.
   */
  waitForInput(): void {
    const reminders = this.fromOrdewell.length;
    this.emitTurnEnd('completed');
    if (this.fromOrdewell.length > reminders) this.emitTurnEnd('completed');
  }
  /** The next turn opens with the oldest message, the person's run of them glued as one (ADR-0023, F1). */
  emitTurnEnd(reason: StructuredTurnEnd): void {
    const apart = this.messages.findIndex((m) => !this.gluable(m));
    const head = this.messages[0];
    const turn = head && this.gluable(head) ? this.messages.slice(0, apart < 0 ? this.messages.length : apart) : this.messages.slice(0, 1);
    this.messages = this.messages.slice(turn.length);
    if (!head) this.state = 'idle';
    for (const cb of this.turnEndCbs) cb(reason);
    if (head) this.deliver(glued(turn.map((m) => m.text)), head.from);
  }

  private deliver(text: string, from?: TaskMessageFrom): void {
    this.state = 'working';
    this.delivered.push(text);
    if (from === 'ordewell') this.fromOrdewell.push(text);
    this.emitEvent({ type: 'turn_start', text, ...(from ? { from } : {}) });
  }
}

/** An in-memory {@link EventStore}. `failing` makes the next appends reject, as a full disk would. */
export class FakeEventStore implements EventStore {
  readonly events: TreeEvent[] = [];
  failing: Error | null = null;
  private closed = false;

  async append(events: readonly TreeFact[]): Promise<void> {
    if (this.closed) throw new Error('This event log is closed.');
    if (this.failing) throw this.failing;
    for (const event of events) this.events.push({ ...event, seq: this.events.length + 1 });
  }

  async *read(after: number, path?: NodePath): AsyncIterable<TreeEvent> {
    for (const event of [...this.events]) {
      if (event.seq > after && (path === undefined || isWithin(event.node, path))) yield event;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

/**
 * An in-memory {@link ExecutionBackend}, as {@link FakeWorktreeIsolation} fakes
 * git: a count of slots and nothing else. `requests`, `opened` and `released`
 * log what the seam was asked; `holdOpen` keeps an open waiting, `openError`
 * fails one, `refuse` turns a role down, `provenGuarantees` is what its probe
 * proves, and `freed` is what a release does, a pool's tick.
 */
export class FakeExecutionBackend implements ExecutionBackend {
  /** Slots; a planner, a merge and a delegated task take none, as a flat run's do not. */
  limit = Infinity;
  held = 0;
  requests: LeaseRequest[] = [];
  opened: { request: LeaseRequest; spec: LeaseSpec }[] = [];
  released: { id: string; reason: string }[] = [];
  letGoCalls: { taskId: string; keep: boolean; reason: string }[] = [];
  openError: Error | null = null;
  refuse: { role: LeaseRequest['role']; reason: string } | null = null;
  provenGuarantees: readonly Guarantee[] = [];
  /** What exportResult reports of a session, in place of what it is told. */
  sessionState: { nativeSessionId: string } | null = null;
  /** The repositories an open says its worktree holds. */
  repos: readonly LeaseRepo[] = [];
  /** Where an open puts its runner, for a lease that does not run it on this host. */
  placement: RunnerPlacement | null = null;
  /** Brings a task's work back; absent, it is where the attempt ran. */
  collect?: (taskId: string) => Promise<void>;
  /** Waits on what it has running, as a closing Session does; absent, nothing outlives a runner. */
  settle?: () => Promise<void>;
  /** The workspace root's repositories; absent, none is known. */
  checkoutRepos?: () => readonly LeaseRepo[];
  records: LeaseRecord[] = [];
  freed: () => void = () => undefined;
  private openHold: Promise<void> | null = null;
  private nextId = 0;

  /** Make the next open wait until the returned function is called. */
  holdOpen(): () => void {
    let open!: () => void;
    this.openHold = new Promise<void>((resolve) => { open = resolve; });
    return open;
  }

  async probe(): Promise<GuaranteeReport> {
    const at = new Date(0).toISOString();
    return Object.fromEntries(GUARANTEES.map((g) => [g, { proven: this.provenGuarantees.includes(g), by: 'fake probe', at }])) as GuaranteeReport;
  }

  private takesSlot(request: LeaseRequest): boolean {
    return request.role === 'task' || request.role === 'script';
  }

  refusal(request: LeaseRequest): string | null {
    if (this.refuse?.role === request.role) return this.refuse.reason;
    return this.takesSlot(request) && this.held >= this.limit ? `no slot for ${request.node.taskId ?? request.role}` : null;
  }

  reserve(request: LeaseRequest): { lease: ReservedLease } | { refused: string } {
    this.requests.push(request);
    const refused = this.refusal(request);
    if (refused) return { refused };
    const holdsSlot = this.takesSlot(request);
    if (holdsSlot) this.held += 1;
    const id = `lease-${++this.nextId}`;
    let live = true;
    return {
      lease: {
        id,
        holdsSlot,
        open: (spec) => this.open(request, spec),
        release: (reason) => {
          if (!live) return;
          live = false;
          this.released.push({ id, reason });
          if (holdsSlot) this.held -= 1;
          this.freed();
        },
      },
    };
  }

  private async open(request: LeaseRequest, spec: LeaseSpec): Promise<OpenLease> {
    this.opened.push({ request, spec });
    const guarantees = await this.probe();
    refuseUnproven(spec.required, guarantees);
    const hold = this.openHold;
    this.openHold = null;
    await hold;
    if (this.openError) throw this.openError;
    const worktree = spec.workspace.kind === 'worktree';
    return {
      workspace: { cwd: worktree ? `/fake-lease/${spec.task?.id}` : '/repo', worktree, ...(this.repos.length ? { repos: this.repos } : {}) },
      guarantees,
      exportResult: (session) => ({ refs: {}, sessionState: { ...session, ...this.sessionState } }),
      ...(this.placement ? { placement: this.placement } : {}),
    };
  }

  async letGo(taskId: string, { keep, landing, reason }: { keep: boolean; landing?: Promise<unknown> | null; reason: string }): Promise<void> {
    await landing;
    this.letGoCalls.push({ taskId, keep, reason });
  }

  async list(): Promise<readonly LeaseRecord[]> {
    return this.records;
  }
}

export type FakeIsolationCall =
  | { op: 'isActive'; workspaceRoot: string }
  | { op: 'stash'; workspaceRoot: string }
  | { op: 'startRun'; workspaceRoot: string }
  | { op: 'prepare' | 'reopen' | 'verifyRepair'; taskId: string }
  | { op: 'integrate'; taskId: string }
  | { op: 'release'; taskId: string; keep: boolean }
  | { op: 'handoff' | 'pruneOrphans' | 'reviewDiff' | 'mergeIntoCheckedOut' | 'mergeBlocks' | 'checkedOutHeads' | 'sweep' | 'findInHead' | 'snapshotTree' | 'changedSince' | 'userBranchHolds' }
  | { op: 'diffSince' | 'restoreSince'; paths: string[] }
  | { op: 'discard'; integration: IntegrationDisposal }
  | { op: 'readLanded' | 'revert' | 'removeLandedWorktrees'; taskIds: readonly string[] };

/**
 * An in-memory {@link IWorktreeIsolation} for scheduling tests: no git, no
 * filesystem. Every call is logged in `calls`; `prepare` hands back a
 * deterministic fake cwd. Set `availability` to exercise the fallbacks, `outcomes`
 * to script a conflict, and `holdIntegration` to keep a task un-integrated so a
 * test can observe that its dependents wait. `repos` makes the run a group of
 * several; `changes` and `stopsIn` say which of them a task changes and where
 * its landing stops. `repairEvidence` scripts what a conflict repair's
 * evidence check finds, and `removal` what a removal kept back.
 */
export class FakeWorktreeIsolation implements IWorktreeIsolation {
  availability: IsolationAvailability = { active: true };
  /** Where its worktrees are said to be: a child plan's must be under its run's own `.ordewell/worktrees`. */
  worktrees = '/fake-worktrees';
  /** What `gitShortfall` answers. */
  gitShortfallText: string | null = null;
  /** The repo paths `startRun` groups: a group of one at `.` unless set. */
  repos: string[] = [SELF_REPO];
  /** Per task id, the repos it changes; every repo of the group when not listed. */
  changes = new Map<string, string[]>();
  /** Per task id, the repo its landing stops in when its outcome is not `merged`; its first changed repo when not listed. */
  stopsIn = new Map<string, string>();
  /** Per task id, the files a `conflict` outcome names; empty when not listed. */
  conflictFiles = new Map<string, string[]>();
  /** What `mergeIntoCheckedOut` answers; a `merged` one also puts every landed task in HEAD, as git would. */
  mergeResult: IsolationMergeResult = { outcome: 'merged' };
  /** What {@link checkedOutHeads} reads: the commit each repo has checked out, by path. Move one to stand for the user acting there. */
  heads: Record<string, string> = { '.': 'head-1' };
  /** Task ids whose landed work `findInHead` finds in HEAD besides those a merge put there, as a merge by hand would. */
  mergedByHand = new Set<string>();
  /** What `snapshotTree` answers; null as for a workspace with no repo. */
  treeSnapshot: TreeSnapshot | null = {};
  /** What `changedSince` answers: the tracked files an ops task changed. */
  changedFiles: string[] = [];
  /** What `startRun` shares and `prepare` copies, to exercise their notices. */
  shared: string[] = [];
  sharedRepos: string[] = [];
  copied: string[] = [];
  setupFailed: SetupFailure[] = [];
  /** Set to make `startRun` throw, as git does when no repo of the group can be isolated. */
  startRunError: Error | null = null;
  /** Set to make `discard` / `sweep` throw after logging the call. */
  discardError: Error | null = null;
  sweepError: Error | null = null;
  /** What `pruneOrphans` reports as kept back from the sweep. */
  keptOnPrune: IsolationPruneResult['kept'] = [];
  /** Task ids whose worktree `holdsUnlandedWork` finds work in; null, every task's, as for a worktree git cannot read. */
  unlandedWork: Set<string> | null = null;
  /** Task ids `holdsUnmergedWork` finds work the user's branch lacks in; null, every task's, as where git cannot say. Asked of the whole run, it answers `runUnmerged`. */
  unmergedWork: Set<string> | null = null;
  runUnmerged = true;
  /** What `userBranchHolds` answers: no unless a test says git finds every integration tip in the user's branch. */
  branchHolds = false;
  /**
   * What every removal — a `release` that removes, `discard`, `pruneOrphans` —
   * reports it kept back. A refused task keeps its record, as git's does.
   */
  removal: IsolationRemoval = noRemoval();
  /** Per task id; a task not listed integrates as `merged`. */
  outcomes = new Map<string, IsolationOutcome>();
  /** What `revert` stops with; a revert that goes through when null. */
  revertStop: Exclude<IsolationRevertResult, { outcome: 'reverted' }> | null = null;
  /** What `readLanded` finds of a task's work in the user's branch, by task id. */
  inBranch = new Map<string, RevertCommand[]>();
  /** Per task id, what `verifyRepair` finds; a task not listed passes. */
  repairEvidence = new Map<string, RepairEvidence>();
  calls: FakeIsolationCall[] = [];
  private holds = new Map<string, Promise<void>>();
  private verifyHolds = new Map<string, Promise<void>>();
  private revertHold: Promise<void> | null = null;
  private runCount = 0;

  /** New commits on the user's branch: the next call that may take them in does, once. */
  newCommits: TookIn[] = [];
  private takeInNew(watch: TakeInWatch): void {
    const took = this.newCommits.splice(0);
    if (took.length === 0) return;
    watch.persist();
    watch.took(took);
  }

  private log(call: FakeIsolationCall): void { this.calls.push(call); }

  /** Task ids in the order `op` was called for them. */
  taskIdsFor(op: 'prepare' | 'reopen' | 'verifyRepair' | 'integrate' | 'release'): string[] {
    return this.calls.flatMap((c) => (c.op === op && 'taskId' in c ? [c.taskId] : []));
  }

  /** Make `integrate` for this task wait until the returned function is called. */
  holdIntegration(taskId: string): () => void {
    let open!: () => void;
    this.holds.set(taskId, new Promise<void>((resolve) => { open = resolve; }));
    return open;
  }

  /** Make the next `revert` wait, past its `refusal`, until the returned function is called. */
  holdRevert(): () => void {
    let open!: () => void;
    this.revertHold = new Promise<void>((resolve) => { open = resolve; });
    return open;
  }

  /** Make `verifyRepair` for this task wait until the returned function is called. */
  holdVerification(taskId: string): () => void {
    let open!: () => void;
    this.verifyHolds.set(taskId, new Promise<void>((resolve) => { open = resolve; }));
    return open;
  }

  async gitShortfall(): Promise<string | null> {
    return this.gitShortfallText;
  }

  async isActive(workspaceRoot: string): Promise<IsolationAvailability> {
    this.log({ op: 'isActive', workspaceRoot });
    return this.availability;
  }

  /** Like git: once the tracked changes are stashed, the tree is no longer dirty. */
  async stash(workspaceRoot: string): Promise<void> {
    this.log({ op: 'stash', workspaceRoot });
    if (!this.availability.active && this.availability.reason === 'dirty') this.availability = { active: true };
  }

  async startRun(workspaceRoot: string, stateRoot?: string): Promise<IsolationRun> {
    this.log({ op: 'startRun', workspaceRoot });
    if (this.startRunError) throw this.startRunError;
    const id = `run${++this.runCount}`;
    return {
      id,
      workspaceRoot,
      ...(stateRoot !== undefined ? { stateRoot } : {}),
      repos: this.repos.map((repo) => ({
        path: repo, root: `${workspaceRoot}/${repo}`.replace(/\/\.$/, ''), baseRef: 'base0000', baseBranch: 'main', integrationBranch: integrationBranchFor(id),
      })),
      shared: [...this.shared],
      sharedRepos: [...this.sharedRepos],
      tasks: {},
      ...freshLedger(),
    };
  }

  async prepare(task: Task, run: IsolationRun, _intent?: PrepareIntent, opts: { readOnly?: boolean; takeIn?: TakeInWatch } = {}): Promise<PreparedTask> {
    this.log({ op: 'prepare', taskId: task.id });
    if (opts.takeIn) this.takeInNew(opts.takeIn);
    const name = `${task.order}-${task.id}`;
    const cwd = `${this.worktrees}/${run.id}/${name}`;
    const branch = `ordewell/${run.id}/${name}`;
    run.tasks[task.id] = {
      taskId: task.id, order: task.order, title: task.title, branch, workspace: cwd, status: 'active',
      repos: Object.fromEntries(run.repos.map((r) => [r.path, { worktree: r.path === SELF_REPO ? cwd : `${cwd}/${r.path}`, linked: [] }])),
      ...(opts.readOnly ? { readOnly: true } : {}),
    };
    return { cwd, branch, copied: [...this.copied], ...(this.setupFailed.length > 0 ? { setupFailed: [...this.setupFailed] } : {}) };
  }

  /** Like git: the same cwd, each changed repo's tip recorded, the repair counted. */
  async reopen(task: Task, run: IsolationRun): Promise<PreparedTask> {
    this.log({ op: 'reopen', taskId: task.id });
    const record = run.tasks[task.id];
    if (record?.status !== 'conflict') throw new Error(`Task ${task.order} has no conflict to repair`);
    const changed = Object.entries(record.repos).filter(([repo, entry]) => entry.changed || repo === record.conflictRepo).map(([repo]) => repo);
    const files = (record.conflictFiles ?? []).map((file) => (record.conflictRepo && record.conflictRepo !== SELF_REPO ? `${record.conflictRepo}/${file}` : file));
    record.repairs = (record.repairs ?? 0) + 1;
    record.repairBase = Object.fromEntries(changed.map((repo) => [repo, `tip-${repo}`]));
    record.repairedFiles = [...new Set([...(record.repairedFiles ?? []), ...files])];
    record.status = 'repairing';
    return { cwd: record.workspace, branch: record.branch, copied: [] };
  }

  async verifyRepair(task: Task, _run: IsolationRun): Promise<RepairEvidence> {
    this.log({ op: 'verifyRepair', taskId: task.id });
    await this.verifyHolds.get(task.id);
    return this.repairEvidence.get(task.id) ?? { ok: true };
  }

  /** Like git: the landing is recorded and persisted before the (held) merge, and cleared once it settles. */
  async integrate(task: Task, run: IsolationRun, persist: () => void = () => undefined, commit?: HandoffCommit): Promise<IsolationOutcome> {
    this.log({ op: 'integrate', taskId: task.id });
    const record = run.tasks[task.id];
    if (!record) return 'failed';
    if (commit) record.commit = commit;
    if (record.readOnly) {
      record.status = 'failed';
      record.landingError = 'a read-only task lands nothing';
      return 'failed';
    }
    const changed = this.changes.get(task.id) ?? run.repos.map((r) => r.path);
    for (const [repo, entry] of Object.entries(record.repos)) entry.changed = changed.includes(repo) || (entry.changed ?? false);
    if (changed.length > 0) {
      run.landing = { taskId: task.id, tips: Object.fromEntries(changed.map((repo) => [repo, `tip-${repo}`])) };
      persist();
    }
    await this.holds.get(task.id);
    delete run.landing;
    const outcome = this.outcomes.get(task.id) ?? 'merged';
    record.status = outcome;
    delete record.repairBase;
    if (outcome === 'merged') {
      delete record.conflictRepo;
      delete record.conflictFiles;
      recordLanding(run, record, changed.map((repo) => [repo, `tip-${repo}`] as const));
    } else {
      record.conflictRepo = this.stopsIn.get(task.id) ?? changed[0] ?? SELF_REPO;
      const files = this.conflictFiles.get(task.id);
      if (files) record.conflictFiles = files;
      else delete record.conflictFiles;
    }
    return outcome;
  }

  /** Newest landing first, read as the plan's highest order: scheduling tests land in plan order. */
  async readLanded(run: IsolationRun, taskIds: readonly string[]): Promise<LandedWork> {
    this.log({ op: 'readLanded', taskIds });
    const records = taskIds.flatMap((id) => landedTaskOf(run, id) ?? []).sort((a, b) => b.order - a.order);
    const tasks = records.map((r) => ({ taskId: r.taskId, order: r.order, title: r.title, repos: landedReposOf(run, r.taskId) }));
    return { ok: true, tasks, inBranch: records.flatMap((r) => this.inBranch.get(r.taskId) ?? []) };
  }

  /** Like git: the turn, then the judgement, then the records go in one step with the tasks back. */
  async revert(run: IsolationRun, taskIds: readonly string[], watch: RevertWatch): Promise<IsolationRevertResult> {
    this.log({ op: 'revert', taskIds });
    const hold = this.revertHold;
    this.revertHold = null;
    await hold;
    const reason = watch.refusal();
    if (reason) return { outcome: 'refused', reason };
    if (this.revertStop) return this.revertStop;
    const landed = await this.readLanded(run, taskIds);
    if (!landed.ok) return { outcome: 'failed', error: landed.error };
    if (landed.inBranch.length > 0) return { outcome: 'in-branch', commands: landed.inBranch };
    run.landing = { taskId: taskIds[0], tips: {}, reverts: {} };
    watch.persist();
    delete run.landing;
    forgetReverted(run, taskIds);
    watch.settled(taskIds);
    return { outcome: 'reverted', tasks: landed.tasks };
  }

  async release(run: IsolationRun, taskId: string, opts: { keep: boolean; record?: IsolationTaskRecord }): Promise<IsolationRemoval> {
    this.log({ op: 'release', taskId, keep: opts.keep });
    // Like git: a newer start's record, made while this release waited its turn, is not this one's.
    if (opts.record && run.tasks[taskId] !== opts.record) return noRemoval();
    const record = run.tasks[taskId];
    // Like git: a read-only task's record goes whole, with nothing kept (ADR-0046).
    if (record?.readOnly) {
      delete run.tasks[taskId];
      return noRemoval();
    }
    const removal = opts.keep || !record ? noRemoval() : this.removed();
    const refused = removal.refused.some((r) => r.task?.taskId === taskId);
    if (!opts.keep && !refused) delete run.tasks[taskId];
    else if (record?.status === 'active') record.status = 'kept';
    else if (record?.status === 'repairing') {
      record.status = 'conflict';
      delete record.repairBase;
    }
    return removal;
  }

  private removed(): IsolationRemoval {
    return { preserved: [...this.removal.preserved], refused: [...this.removal.refused] };
  }

  async handoff(run: IsolationRun): Promise<IsolationHandoff> {
    this.log({ op: 'handoff' });
    return handoffOf(run);
  }

  async pruneOrphans(): Promise<IsolationPruneResult> {
    this.log({ op: 'pruneOrphans' });
    return { kept: [...this.keptOnPrune], ...this.removed() };
  }
  async holdsUnlandedWork(_run: IsolationRun, record: IsolationTaskRecord): Promise<boolean> {
    return this.unlandedWork?.has(record.taskId) ?? true;
  }
  async holdsUnmergedWork(_run: IsolationRun, record?: IsolationTaskRecord): Promise<boolean> {
    if (!record) return this.runUnmerged;
    return this.unmergedWork?.has(record.taskId) ?? true;
  }
  /** Worktree folders `unreadableWorktrees` finds git cannot read. */
  unreadable: string[] = [];
  async unreadableWorktrees(): Promise<string[]> {
    return this.unreadable;
  }
  async removeLandedWorktrees(_run: IsolationRun, taskIds: readonly string[]): Promise<string[]> {
    this.log({ op: 'removeLandedWorktrees', taskIds });
    return [];
  }
  async userBranchHolds(): Promise<boolean> {
    this.log({ op: 'userBranchHolds' });
    return this.branchHolds;
  }
  async reviewDiff(): Promise<string> { this.log({ op: 'reviewDiff' }); return ''; }
  async mergeIntoCheckedOut(run: IsolationRun, takeIn?: TakeInWatch): Promise<IsolationMergeResult> {
    this.log({ op: 'mergeIntoCheckedOut' });
    if (takeIn) this.takeInNew(takeIn);
    if (this.mergeResult.outcome === 'merged') {
      for (const record of Object.values(run.tasks)) if (record.status === 'merged') this.mergedByHand.add(record.taskId);
    }
    return this.mergeResult;
  }
  /** What {@link mergeResult} blocks on, read as a merge would read it, merging nothing. */
  async mergeBlocks(): Promise<IsolationMergeBlock[]> {
    this.log({ op: 'mergeBlocks' });
    return this.mergeResult.outcome === 'blocked' ? this.mergeResult.blocked : [];
  }
  async checkedOutHeads(): Promise<Record<string, string>> {
    this.log({ op: 'checkedOutHeads' });
    return { ...this.heads };
  }
  async findInHead(run: IsolationRun): Promise<string[]> {
    this.log({ op: 'findInHead' });
    const changed: string[] = [];
    for (const record of Object.values(run.tasks)) {
      if (record.status !== 'merged') continue;
      const merged = this.mergedByHand.has(record.taskId);
      if (merged === !!record.inHead) continue;
      if (merged) record.inHead = true;
      else delete record.inHead;
      changed.push(record.taskId);
    }
    return changed;
  }
  async snapshotTree(): Promise<TreeSnapshot | null> { this.log({ op: 'snapshotTree' }); return this.treeSnapshot; }
  async changedSince(): Promise<string[]> { this.log({ op: 'changedSince' }); return [...this.changedFiles]; }
  async diffSince(_root: string, _snapshot: TreeSnapshot, paths: readonly string[]): Promise<string | null> {
    this.log({ op: 'diffSince', paths: [...paths] });
    return paths.map((p) => `diff --git a/${p} b/${p}\n`).join('');
  }
  async restoreSince(_root: string, _snapshot: TreeSnapshot, paths: readonly string[]): Promise<string[]> {
    this.log({ op: 'restoreSince', paths: [...paths] });
    this.changedFiles = this.changedFiles.filter((f) => !paths.includes(f));
    return [];
  }
  async discard(_run: IsolationRun, opts: { integration: IntegrationDisposal }): Promise<IsolationRemoval> {
    this.log({ op: 'discard', integration: opts.integration });
    if (this.discardError) throw this.discardError;
    return this.removed();
  }
  async sweep(): Promise<void> {
    this.log({ op: 'sweep' });
    if (this.sweepError) throw this.sweepError;
  }
}
