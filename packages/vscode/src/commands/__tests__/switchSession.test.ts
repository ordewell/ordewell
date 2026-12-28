import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  BufferedTaskOutputSource, createSession, createTask, LeaseHost, loadSession, PlannerTurnDiscardedError, RunnerRegistry, saveSession,
  type IAiService, type IRunner, type LegacyPlanState, type ModelResolver, type Session,
} from '@ordewell/core';
import { fakeConfig, fakeFileSystem, FakeRunnerSession } from '@ordewell/core/testing';
import { registerCommands, type CommandDeps } from '../CommandRegistry';

const registerCommand = vscode.commands.registerCommand as unknown as ReturnType<typeof vi.fn>;
const executeCommand = vscode.commands.executeCommand as unknown as ReturnType<typeof vi.fn>;
const showWarningMessage = vscode.window.showWarningMessage as unknown as ReturnType<typeof vi.fn>;

const RUN_QUESTION = 'A run is executing. Switching to another session stops it; this session is kept as it is.';
const RUN_YES = 'Switch and stop the run';
const TURN_QUESTION = 'The planner is still answering. Switching to another session loses that answer; this session is kept as it is.';
const TURN_YES = 'Switch and stop the planner';

const at = '2026-01-01T00:00:00Z';
function plan(id: string): LegacyPlanState {
  return {
    tasks: [createTask({ id, order: 1, title: `Task ${id}`, prompt: `do ${id}`, assignedRunner: 'claude-code', taskMode: 'acceptEdits' })],
    generatedAt: at,
    status: 'approved',
    runners: ['claude-code'],
    lastUpdated: at,
    conversationHistory: [
      { role: 'user', content: `goal of ${id}`, timestamp: at },
      { role: 'assistant', content: 'Planned.', timestamp: at },
      { role: 'user', content: 'add tests', timestamp: at },
      { role: 'assistant', content: 'Added.', timestamp: at },
    ],
  };
}

/** A window over a real Session on real files; only the runner and the planner are fakes. */
describe('switching to another session while this one is at work', () => {
  let workspace: string;
  let session: Session;
  let runners: FakeRunnerSession[];
  /** Answers the planner turn in flight. */
  let reply: ((text: string) => void) | undefined;
  let restoreChat: ReturnType<typeof vi.fn>;
  let commands: Map<string, (...args: unknown[]) => Promise<unknown>>;

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-switch-'));
    saveSession(plan('mine'), 'my goal', workspace, 'session-mine');
    saveSession(plan('other'), 'other goal', workspace, 'session-other');
    for (const fn of [registerCommand, executeCommand, showWarningMessage]) fn.mockReset();
    runners = [];
    reply = undefined;
    const runner = {
      spawn: vi.fn(async (opts: Parameters<IRunner['spawn']>[0]) => {
        const spawned = new FakeRunnerSession(`s${runners.length + 1}`, opts.taskId, `native-${opts.taskId}`);
        vi.spyOn(spawned, 'stop').mockImplementation(async () => { setImmediate(() => spawned.emitExit(1)); });
        runners.push(spawned);
        return spawned;
      }),
      stop: vi.fn(),
      stopAll: vi.fn(() => { for (const spawned of runners) void spawned.stop(); }),
      activeCount: 0,
    } as unknown as IRunner;
    const answer = (): ReturnType<IAiService['startConversation']> => new Promise((resolve) => {
      reply = (text) => resolve({ kind: 'message', text, researchLog: [] });
    });
    session = createSession({
      config: fakeConfig(),
      notifications: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), confirm: vi.fn().mockResolvedValue(undefined) },
      runner,
      registry: new RunnerRegistry(),
      workspaceRoot: () => workspace,
      fsAdapter: fakeFileSystem(),
      broadcast: vi.fn(),
      modelResolver: { getCachedRunnerModels: () => [], modelsForRunners: vi.fn().mockResolvedValue({}) } as unknown as ModelResolver,
      settings: () => ({}),
      aiService: { startConversation: answer, continueConversation: answer, hasActiveConversation: () => false, reset: () => {} } as unknown as IAiService,
      taskOutput: new BufferedTaskOutputSource(),
    });
    session.loadPlan(loadSession('session-mine', workspace)!.plan, 'my goal', workspace, { sessionId: 'session-mine' });
    restoreChat = vi.fn();
    registerCommands({ subscriptions: [] } as unknown as vscode.ExtensionContext, {
      session,
      chatProvider: { restoreChat, showPlan: vi.fn(), adoptRun: vi.fn(), showError: vi.fn() },
      fsAdapter: { getWorkspaceRoot: () => workspace },
      setCurrentPlan: vi.fn(),
      setCurrentGoal: vi.fn(),
      persistState: vi.fn(),
      isGeneratingPlan: () => session.isPlannerBusy,
      sendRunSettings: vi.fn(),
      sendRunners: vi.fn(),
      settingsService: { getEnabledRunners: () => undefined, updateEnabledRunners: vi.fn() },
      config: { enabledRunners: [] },
      log: vi.fn(),
    } as unknown as CommandDeps);
    commands = new Map(registerCommand.mock.calls.map(([id, run]) => [id as string, run as () => Promise<unknown>]));
    executeCommand.mockImplementation(async (id: string, ...args: unknown[]) => commands.get(id)?.(...args));
  });
  afterEach(() => {
    session.destroy();
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  const open = (id: string) => commands.get('ordewell.loadSessionById')!(id);
  /** A planner turn under way, which `reply` answers. Wrapped, so awaiting its start does not await the answer. */
  async function answering(): Promise<{ turn: Promise<unknown> }> {
    const turn = session.continueConversation('why this order?');
    turn.catch(() => undefined);
    await vi.waitFor(() => expect(reply).toBeDefined());
    return { turn };
  }

  async function run(): Promise<void> {
    await session.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(runners).toHaveLength(1));
    expect(session.isExecuting).toBe(true);
  }

  it('asks first, and leaves the run going when the user stays, or when the session picked cannot be opened', async () => {
    await run();
    showWarningMessage.mockResolvedValue(undefined);

    expect(await open('session-other')).toBe(false);

    expect(showWarningMessage).toHaveBeenCalledWith(RUN_QUESTION, { modal: true }, RUN_YES);
    expect(runners[0]!.stop).not.toHaveBeenCalled();
    expect(session.isExecuting).toBe(true);
    expect(await open('session-gone')).toBe(false);
    expect(showWarningMessage).toHaveBeenCalledTimes(1);
    expect(session.isExecuting).toBe(true);
    expect(session.sessionId).toBe('session-mine');
    expect(restoreChat).not.toHaveBeenCalled();
  });

  it('stops the run and opens the other session on a yes, and asks nothing on the way back, with nothing at work', async () => {
    await run();
    showWarningMessage.mockResolvedValue(RUN_YES);

    expect(await open('session-other')).toBe(true);

    expect(showWarningMessage.mock.calls).toEqual([[RUN_QUESTION, { modal: true }, RUN_YES]]);
    expect(runners[0]!.stop).toHaveBeenCalled();
    expect(session.sessionId).toBe('session-other');
    expect(session.isExecuting).toBe(false);
    expect(loadSession('session-mine', workspace)!.plan.tasks.map((t) => [t.id, t.status])).toEqual([['mine', 'pending']]);

    expect(await open('session-mine')).toBe(true);
    expect(session.sessionId).toBe('session-mine');
    expect(showWarningMessage).toHaveBeenCalledTimes(1);
  });

  it('asks about a run still on its way to its first task, which a switch stops too', async () => {
    const starting = session.execute({ command: 'run_plan' }, { kind: 'user' });
    expect(session.activity).toMatchObject({ starting: true, running: false });
    showWarningMessage.mockResolvedValue(undefined);

    expect(await open('session-other')).toBe(false);

    expect(showWarningMessage.mock.calls).toEqual([[RUN_QUESTION, { modal: true }, RUN_YES]]);
    await starting;
    await vi.waitFor(() => expect(runners).toHaveLength(1));
    expect(session.sessionId).toBe('session-mine');
  });

  it.each(['forkConversation', 'rewindConversation'])('asks for %s too about a run on its way to its first task', async (command) => {
    const starting = session.execute({ command: 'run_plan' }, { kind: 'user' });
    showWarningMessage.mockResolvedValue(undefined);

    await commands.get(`ordewell.${command}`)!('2');

    expect(showWarningMessage.mock.calls.map(([question]) => question)).toEqual([expect.stringContaining('Switching to the fork stops it')]);
    await starting;
    await vi.waitFor(() => expect(runners).toHaveLength(1));
    expect(session.sessionId).toBe('session-mine');
  });

  it('asks nothing for a session another host has open, which it cannot open, and leaves the run going', async () => {
    const daemon = new LeaseHost({ id: 'daemon' });
    daemon.lease(() => undefined).claim('session-other', workspace);
    try {
      await run();
      showWarningMessage.mockResolvedValue(RUN_YES);

      expect(await open('session-other')).toBe(false);

      expect(showWarningMessage).not.toHaveBeenCalled();
      expect(vscode.window.showErrorMessage).toHaveBeenLastCalledWith(expect.stringMatching(/^Failed to load session: This session is open in another Ordewell host/));
      expect(session.isExecuting).toBe(true);
      expect(session.sessionId).toBe('session-mine');
    } finally {
      daemon.releaseAll();
    }
  });

  it('does nothing when the session picked is the one already open, its run going on', async () => {
    await run();

    expect(await open('session-mine')).toBe(true);

    expect(showWarningMessage).not.toHaveBeenCalled();
    expect(runners[0]!.stop).not.toHaveBeenCalled();
    expect(session.isExecuting).toBe(true);
    expect(restoreChat).not.toHaveBeenCalled();

    // Another host took it over, which stops the run here: picking it again asks for it back.
    await session.execute({ command: 'stop_run' }, { kind: 'user' });
    vi.spyOn(session, 'heldElsewhere').mockReturnValueOnce({} as never);
    expect(await open('session-mine')).toBe(true);
    expect(restoreChat).toHaveBeenCalledTimes(1);
  });

  it('asks before the answer of a planner still at it is lost, and lets it finish when the user stays', async () => {
    const { turn } = await answering();
    showWarningMessage.mockResolvedValue(undefined);

    expect(await open('session-other')).toBe(false);

    expect(showWarningMessage.mock.calls).toEqual([[TURN_QUESTION, { modal: true }, TURN_YES]]);
    reply!('Here is why.');
    await turn;
    expect(loadSession('session-mine', workspace)!.plan.conversationHistory!.at(-1)!.content).toBe('Here is why.');
  });

  it('drops the planner\'s answer on a yes, and keeps the message it was answering', async () => {
    const { turn } = await answering();
    const ended = expect(turn).rejects.toBeInstanceOf(PlannerTurnDiscardedError);
    showWarningMessage.mockResolvedValue(TURN_YES);

    expect(await open('session-other')).toBe(true);

    expect(showWarningMessage).toHaveBeenCalledTimes(1);
    await ended;
    expect(session.sessionId).toBe('session-other');
    expect(loadSession('session-mine', workspace)!.plan.pendingTurns).toMatchObject([{ text: 'why this order?' }]);
  });

  it('asks once when a run and the planner are both at work, and says both', async () => {
    await run();
    await answering();
    showWarningMessage.mockResolvedValue(RUN_YES);

    expect(await open('session-other')).toBe(true);

    expect(showWarningMessage.mock.calls).toEqual([
      [RUN_QUESTION, { modal: true, detail: 'The planner is still answering, and that answer is lost.' }, RUN_YES],
    ]);
  });

  it('asks about a run that started while the question about the planner was open', async () => {
    const { turn } = await answering();
    showWarningMessage.mockImplementationOnce(async () => { reply!('Done.'); await turn; await run(); return TURN_YES; }).mockResolvedValueOnce(undefined);

    expect(await open('session-other')).toBe(false);

    expect(showWarningMessage.mock.calls.map(([question]) => question)).toEqual([TURN_QUESTION, RUN_QUESTION]);
    expect(session.isExecuting).toBe(true);
  });

  it.each(['forkConversation', 'rewindConversation'])('asks once for %s, in its own words, and again before leaving a run of the fork', async (command) => {
    await run();
    showWarningMessage.mockResolvedValue('Fork and stop the run');

    await commands.get(`ordewell.${command}`)!('2');

    expect(showWarningMessage.mock.calls.map(([question]) => question)).toEqual([expect.stringContaining('Switching to the fork stops it')]);
    expect(session.sessionId).not.toBe('session-mine');
    expect(session.isExecuting).toBe(false);

    runners = [];
    await run();
    showWarningMessage.mockClear().mockResolvedValue(RUN_YES);
    expect(await open('session-mine')).toBe(true);
    expect(showWarningMessage.mock.calls).toEqual([[RUN_QUESTION, { modal: true }, RUN_YES]]);
  });
});
