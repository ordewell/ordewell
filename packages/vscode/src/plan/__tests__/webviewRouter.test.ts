import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { createSession, flattenTasks, loadSession, loadState, saveState, RunnerRegistry, BufferedTaskOutputSource, createTask, detectInstalledPlanner, PlannerNotReadyError, PlannerTurnStoppedError, resetInstalledPlanner } from '@ordewell/core';
import type { IAiService, IRunner, LegacyPlanState, ModelResolver, PlannerUsability, Session, SessionMessage } from '@ordewell/core';
import { fakeConfig, fakeFileSystem } from '@ordewell/core/testing';
import { ChatViewProvider } from '../../providers/ChatViewProvider';
import type { HostToWebview, WebviewToHost } from '@ordewell/ui/protocol';
import { routeWebviewMessage, sendNextHeldPrompt, type WebviewRouterDeps } from '../webviewRouter';
import { fakeExtensionHandlers } from '../../test/extensionHandlers';
import { restoreState } from '../../state/StatePersistence';

const showWarningMessage = vscode.window.showWarningMessage as unknown as ReturnType<typeof vi.fn>;

function plan(): LegacyPlanState {
  const at = '2026-01-01T00:00:00Z';
  return {
    tasks: [
      createTask({ id: 't1', order: 1, title: 'Parse JSON', prompt: 'do it', assignedRunner: 'claude-code', taskMode: 'default' }),
      createTask({ id: 't2', order: 2, title: 'Stream it', prompt: 'then this', assignedRunner: 'claude-code', dependencies: ['t1'] }),
    ],
    generatedAt: at,
    status: 'draft',
    runners: ['claude-code'],
    lastUpdated: at,
    conversationHistory: [
      { role: 'user', content: 'build me a parser', timestamp: at },
      { role: 'assistant', content: 'Plan generated with 2 tasks.', timestamp: at, kind: 'plan_generated' },
    ],
  };
}

/** One task as the session holds it now, read through its public plan tree. */
function taskOf(session: Pick<Session, 'planTasks'>, taskId: string) {
  return flattenTasks(session.planTasks).find((t) => t.id === taskId);
}

function harness(aiService: Partial<IAiService> = { hasActiveConversation: () => false }, config = fakeConfig()) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-router-'));
  const broadcasts: SessionMessage[] = [];
  const posts: HostToWebview[] = [];
  const chatProvider = new ChatViewProvider({ toString: () => 'file:///ext' } as unknown as vscode.Uri);
  chatProvider.postMessage = (msg) => { posts.push(msg); };
  const runner = { spawn: vi.fn(), stop: vi.fn(), stopAll: vi.fn(), activeCount: 0 } as unknown as IRunner;
  const session = createSession({
    config,
    notifications: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), confirm: vi.fn().mockResolvedValue(undefined) },
    runner,
    registry: new RunnerRegistry(),
    workspaceRoot: () => workspace,
    fsAdapter: fakeFileSystem(),
    broadcast: (msg) => { broadcasts.push(msg); chatProvider.conversation.receive(msg); },
    modelResolver: { getCachedRunnerModels: () => [], modelsForRunners: vi.fn().mockResolvedValue({}) } as unknown as ModelResolver,
    settings: () => ({}),
    aiService: { reset: () => {}, ...aiService } as unknown as IAiService,
    taskOutput: new BufferedTaskOutputSource(),
  });
  session.loadPlan(plan(), 'build me a parser', workspace, { persist: false });

  let current = session.planState!;
  let goal = 'build me a parser';
  let pending: string[] | undefined;
  const deps: WebviewRouterDeps = {
    session,
    chatProvider,
    modelResolver: {} as unknown as WebviewRouterDeps['modelResolver'],
    runnerRegistry: new RunnerRegistry(),
    config: { aiProvider: 'openrouter', apiKey: 'sk-test', getProviderApiKey: () => 'sk-test', planningModel: 'some/model', enabledRunners: ['claude-code'] } as unknown as WebviewRouterDeps['config'],
    fsAdapter: { getWorkspaceRoot: () => workspace } as unknown as WebviewRouterDeps['fsAdapter'],
    runner: { stopAll: vi.fn() } as unknown as WebviewRouterDeps['runner'],
    notifications: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), confirm: vi.fn() },
    getCurrentPlan: () => current,
    setCurrentPlan: (p) => { current = p; },
    getCurrentGoal: () => goal,
    setCurrentGoal: (g) => { goal = g; },
    isGeneratingPlan: () => session.isPlannerBusy,
    persistState: vi.fn(),
    saveCurrentSession: vi.fn(),
    sendRunSettings: vi.fn(),
    sendRunners: vi.fn(),
    settingsService: { getEnabledRunners: () => undefined, updateEnabledRunners: vi.fn() },
    log: () => {},
    extension: fakeExtensionHandlers(),
    getPendingRunners: () => pending,
    runnersListed: () => true,
    setPendingRunners: (r) => { pending = r; },
  };
  const route = (msg: WebviewToHost) => routeWebviewMessage(msg, deps);
  const lastPlan = () => posts.filter((m): m is Extract<HostToWebview, { type: 'planUpdated' }> => m.type === 'planUpdated').at(-1)?.plan;
  return { session, deps, route, broadcasts, posts, lastPlan, workspace };
}

describe('webview messages reach the session through one entry point each', () => {
  let h: ReturnType<typeof harness>;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    showWarningMessage.mockReset();
    h = harness();
  });
  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(h.workspace, { recursive: true, force: true });
  });

  describe('the walkthrough (F5)', () => {
    const marked = (key: string) => vi.mocked(vscode.commands.executeCommand).mock.calls
      .some(([command, name, value]) => command === 'setContext' && name === `ordewell.walkthrough.${key}` && value === true);
    beforeEach(() => vi.mocked(vscode.commands.executeCommand).mockClear());

    it('completes its goal step on a goal sent to the planner, not on a slash command', async () => {
      await h.route({ type: 'sendMessage', text: '/help', typed: true });
      expect(marked('goalGiven')).toBe(false);
      vi.spyOn(h.session, 'startPlanning').mockResolvedValue(undefined as never);
      await h.route({ type: 'sendMessage', text: 'add a --json flag to the CLI', typed: true });
      expect(marked('goalGiven')).toBe(true);
    });

    it('completes its approval step when the plan is approved', async () => {
      vi.spyOn(h.session, 'execute').mockResolvedValue({ ok: true, message: 'done' });
      expect(marked('planApproved')).toBe(false);
      await h.route({ type: 'sendSystemCommand', command: 'executePlan', taskId: '' });
      expect(marked('planApproved')).toBe(true);
    });
  });

  it('hands an install guide the first screen links to the extension, to open in the browser', async () => {
    await h.route({ type: 'openLink', url: 'https://github.com/openai/codex' });
    expect(h.deps.extension.openLink).toHaveBeenCalledWith('https://github.com/openai/codex');
  });

  it('answers a task command catalog request from the Session without planner commands', async () => {
    await h.route({ type: 'getTaskCommands', taskId: 't1' });
    expect(h.posts).toContainEqual({ type: 'taskCommands', taskId: 't1', commands: [] });
  });

  describe('task edits', () => {
    it('a model picked on a card is a session edit, broadcast to every surface', async () => {
      const assignment = { modelId: 'claude-opus-4-1', modelLabel: 'Claude Opus 4.1' };
      await h.route({ type: 'editTask', taskId: 't1', edit: { kind: 'model', assignment } });

      expect(taskOf(h.session, 't1')?.assignedModel).toEqual(assignment);
      expect(h.broadcasts).toContainEqual(expect.objectContaining({ type: 'task_updated', taskId: 't1' }));
      expect(h.deps.persistState).toHaveBeenCalled();
    });

    it('a mode the runner does not offer is refused, and the card is re-shown with what was kept', async () => {
      await h.route({ type: 'editTask', taskId: 't1', edit: { kind: 'mode', mode: 'no-such-mode' } });

      expect(taskOf(h.session, 't1')?.taskMode).toBe('default');
      expect(showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('no-such-mode'));
      expect(h.lastPlan()?.tasks.find((t) => t.id === 't1')?.taskMode).toBe('default');
    });

    it('a mode the runner offers lands in the session', async () => {
      await h.route({ type: 'editTask', taskId: 't1', edit: { kind: 'mode', mode: 'plan' } });

      expect(taskOf(h.session, 't1')?.taskMode).toBe('plan');
    });

    it('a prompt edit lands in the session and is shown', async () => {
      await h.route({ type: 'editTask', taskId: 't2', edit: { kind: 'prompt', prompt: 'stream it in chunks' } });

      expect(taskOf(h.session, 't2')?.prompt).toBe('stream it in chunks');
      expect(h.lastPlan()?.tasks.find((t) => t.id === 't2')?.prompt).toBe('stream it in chunks');
    });

  });

  describe('task actions', () => {
    it('skip ends the task as skipped through the scheduler, landing nothing, so its dependents can start', async () => {
      showWarningMessage.mockResolvedValueOnce('Skip');
      await h.route({ type: 'sendSystemCommand', command: 'skip', taskId: 't1' });

      // #2 waits on it, so the user is asked once first (ADR-0029).
      expect(showWarningMessage).toHaveBeenCalledWith('Skip #1 Parse JSON? #2 Stream it depends on it and will go ahead without it.', { modal: true }, 'Skip');
      expect(taskOf(h.session, 't1')?.status).toBe('skipped');
    });

    it('skip of a task not started leaves it as it was when its question is dismissed', async () => {
      showWarningMessage.mockResolvedValueOnce(undefined);
      await h.route({ type: 'sendSystemCommand', command: 'skip', taskId: 't1' });

      expect(taskOf(h.session, 't1')?.status).toBe('pending');
    });

    // Execute re-adopts the plan into the Session; adopting it under an empty
    // workspace sent every later save (one per verdict) to the extension
    // host's cwd instead of the workspace's session store.
    it('execute keeps the session saving into the workspace', async () => {
      await h.route({ type: 'sendSystemCommand', command: 'executePlan', taskId: '' });
      showWarningMessage.mockResolvedValueOnce('Skip');
      await h.route({ type: 'sendSystemCommand', command: 'skip', taskId: 't1' });

      const saved = loadSession(h.session.sessionId, h.workspace);
      expect(saved?.plan.tasks.find((t) => t.id === 't1')?.status).toBe('skipped');
    });

    it.each([
      ['resumeNow', { command: 'retry_task', task: 't1', from: 'session' }],
      ['cancelResume', { command: 'cancel_resume', task: 't1' }],
      ['forceStart', { command: 'force_start', task: 't1' }],
    ] as const)('%s reaches the command seam as the user', async (command, expected) => {
      const execute = vi.spyOn(h.session, 'execute').mockResolvedValue({ ok: true, message: 'done' });
      await h.route({ type: 'sendSystemCommand', command, taskId: 't1' });

      expect(execute).toHaveBeenCalledWith(expected, { kind: 'user' });
    });

    it.each([
      ['markComplete', 'Mark complete', { command: 'mark_complete', task: 't1', confirmed: true, seen: 'pending' }],
      ['markIncomplete', 'Mark not done', { command: 'mark_not_done', task: 't1', confirmed: true, seen: 'pending' }],
    ] as const)('%s reaches the command seam as the user only once the modal is answered %s', async (command, yes, expected) => {
      const execute = vi.spyOn(h.session, 'execute').mockResolvedValue({ ok: true, message: 'done' });
      showWarningMessage.mockClear();
      showWarningMessage.mockResolvedValueOnce(undefined);
      await h.route({ type: 'sendSystemCommand', command, taskId: 't1' });
      expect(execute).not.toHaveBeenCalled();

      showWarningMessage.mockResolvedValueOnce(yes);
      await h.route({ type: 'sendSystemCommand', command, taskId: 't1' });

      expect(showWarningMessage).toHaveBeenLastCalledWith(expect.stringContaining('?'), { modal: true }, yes);
      expect(execute).toHaveBeenCalledWith(expected, { kind: 'user' });
    });

    it('shows the seam\'s refusal of a control, in the seam\'s own words', async () => {
      vi.spyOn(h.session, 'execute').mockResolvedValue({ ok: false, outcome: 'refused', message: 'Task #1 "Parse JSON" is not running, so there is nothing to stop.' });
      showWarningMessage.mockClear();

      await h.route({ type: 'sendSystemCommand', command: 'cancel', taskId: 't1' });
      await h.route({ type: 'sendSystemCommand', command: 'resumeNow', taskId: 't1' });

      expect(showWarningMessage.mock.calls.map((c) => c[0])).toEqual([
        'Task #1 "Parse JSON" is not running, so there is nothing to stop.',
        'Task #1 "Parse JSON" is not running, so there is nothing to stop.',
      ]);
    });

    it('retry reaches the command seam as the user', async () => {
      const execute = vi.spyOn(h.session, 'execute').mockResolvedValue({ ok: true, message: 'Retrying task #2 "Stream it".' });
      await h.route({ type: 'sendSystemCommand', command: 'retry', taskId: 't2' });

      expect(execute).toHaveBeenCalledWith({ command: 'retry_task', task: 't2', from: 'fresh' }, { kind: 'user' });
    });

    it('execute, stop, cancel and run reach the command seam as the user', async () => {
      const execute = vi.spyOn(h.session, 'execute').mockResolvedValue({ ok: true, message: 'done' });

      await h.route({ type: 'sendSystemCommand', command: 'executePlan', taskId: '' });
      await h.route({ type: 'sendSystemCommand', command: 'stopExecution', taskId: '' });
      await h.route({ type: 'sendSystemCommand', command: 'cancel', taskId: 't1' });
      await h.route({ type: 'sendSystemCommand', command: 'runTask', taskId: 't2' });

      expect(execute).toHaveBeenCalledWith({ command: 'run_plan' }, { kind: 'user' });
      expect(execute).toHaveBeenCalledWith({ command: 'stop_run' }, { kind: 'user' });
      expect(execute).toHaveBeenCalledWith({ command: 'stop_task', task: 't1' }, { kind: 'user' });
      expect(execute).toHaveBeenCalledWith({ command: 'run_task', task: 't2' }, { kind: 'user' });
    });

    it('Stop with nothing running is the seam\'s ok no-op: nothing is shown, and the runner is stopped all the same', async () => {
      showWarningMessage.mockClear();

      await h.route({ type: 'sendSystemCommand', command: 'stopExecution', taskId: '' });

      expect(showWarningMessage).not.toHaveBeenCalled();
      expect(h.deps.runner.stopAll).toHaveBeenCalled();
    });

    it('a Stop the seam refuses is shown, and stops nothing', async () => {
      vi.spyOn(h.session, 'execute').mockResolvedValue({ ok: false, outcome: 'refused', message: 'Could not stop the run.' });
      showWarningMessage.mockClear();

      await h.route({ type: 'sendSystemCommand', command: 'stopExecution', taskId: '' });

      expect(showWarningMessage).toHaveBeenCalledWith('Could not stop the run.');
      expect(h.deps.runner.stopAll).not.toHaveBeenCalled();
    });

    it('removes a task only once the user confirms, naming what depends on it', async () => {
      showWarningMessage.mockResolvedValueOnce(undefined);
      await h.route({ type: 'removeTask', taskId: 't1' });
      expect(h.session.planTasks).toHaveLength(2);
      expect(showWarningMessage.mock.calls[0][0]).toContain('#2 Stream it');

      showWarningMessage.mockResolvedValueOnce('Remove');
      await h.route({ type: 'removeTask', taskId: 't1' });
      expect(h.session.planTasks.map((t) => t.id)).toEqual(['t2']);
    });

    it('goes back to the welcome once the last task is removed', async () => {
      showWarningMessage.mockResolvedValue('Remove');
      await h.route({ type: 'removeTask', taskId: 't1' });
      await h.route({ type: 'removeTask', taskId: 't2' });
      expect(h.posts.filter((m) => m.type === 'setState').at(-1)).toEqual({ type: 'setState', state: 'empty' });
    });

    it('adds a drafted task, and ignores a draft with no title', async () => {
      await h.route({ type: 'addTask', draft: { title: '   ', dependencies: [] } });
      expect(h.session.planTasks).toHaveLength(2);

      await h.route({ type: 'addTask', draft: { title: 'Docs', dependencies: ['t2'] } });
      expect(h.session.planTasks.at(-1)).toMatchObject({ title: 'Docs', prompt: 'Docs', dependencies: ['t2'] });
    });

    // What an answer sends and says is the shared handler's (ui's WebviewHandler.test.ts); these are the Session under it, and this window's toast.
    it('answers a waiting checkpoint through the seam as the user, and shows a refusal as a warning beside the card', async () => {
      vi.spyOn(h.session, 'awaitsCheckpoint').mockReturnValue(true);
      const execute = vi.spyOn(h.session, 'execute').mockResolvedValue({ ok: false, outcome: 'refused', message: 'The budget is spent.' });

      await h.route({ type: 'answerCheckpoint', answerId: 'a-t1', taskId: 't1', approved: true, reason: 'Round half up.', raiseTokens: 700_000 });

      expect(execute.mock.calls).toEqual([[{ command: 'answer_checkpoint', task: 't1', answer: 'approve', reason: 'Round half up.', raiseTokens: 700_000 }, { kind: 'user' }]]);
      expect(showWarningMessage).toHaveBeenCalledWith('The budget is spent.');
      expect(h.posts).toContainEqual({ type: 'checkpointResult', answerId: 'a-t1', error: 'The budget is spent.' });
    });

    it('refuses the checkpoint of a task that waits at none in the daemon\'s words, before the seam', async () => {
      const execute = vi.spyOn(h.session, 'execute');

      await h.route({ type: 'answerCheckpoint', answerId: 'a-t1', taskId: 't1', approved: true });

      expect(execute).not.toHaveBeenCalled();
      expect(h.posts.filter((m) => m.type === 'checkpointResult')).toEqual([
        { type: 'checkpointResult', answerId: 'a-t1', error: 'The task is not waiting at a checkpoint: it was answered already, withdrawn, or has no runner left to hear it.' },
      ]);
    });

    it('answers an escalation through the session, and says what held a Merge all it stopped, with no toast', async () => {
      const blocked = [{ repo: '.', reason: 'uncommitted-changes' as const, files: ['src/login.tsx'] }];
      const answer = vi.spyOn(h.session, 'answerEscalation')
        .mockResolvedValueOnce({ ok: false, outcome: 'refused', message: 'Merge all stopped.', payload: { kind: 'merge', result: { outcome: 'blocked', blocked } } });

      await h.route({ type: 'answerEscalation', requestId: 'r1', id: 'merge-gate:t2', option: 'merge', note: 'go', confirmed: true });

      expect(answer.mock.calls).toEqual([['merge-gate:t2', 'merge', 'go', true]]);
      expect(h.posts.filter((m) => m.type === 'escalationAnswered')).toEqual([
        { type: 'escalationAnswered', requestId: 'r1', id: 'merge-gate:t2', ok: false, message: 'Merge all stopped.', heldBy: blocked },
      ]);
      expect(showWarningMessage).not.toHaveBeenCalled();
    });

    describe('a runner request\'s card', () => {
      const runnerRequest = { id: 'ap-1', createdAt: '', request: { kind: 'runner_tool' as const, subject: 'Bash(npm test)', scope: 'Bash', taskId: 't1' } };

      it.each([
        [true, { command: 'answer_approval', task: 't1', approval: 'ap-1', answer: 'allow' }],
        [false, { command: 'answer_approval', task: 't1', approval: 'ap-1', answer: 'deny' }],
      ] as const)('is answered (granted: %s) through the seam as the user', async (granted, expected) => {
        vi.spyOn(h.session, 'outstandingApprovals').mockReturnValue([runnerRequest]);
        const execute = vi.spyOn(h.session, 'execute').mockResolvedValue({ ok: true, message: 'done' });
        const resolve = vi.spyOn(h.session, 'resolveApproval');

        await h.route({ type: 'resolveApproval', id: 'ap-1', granted });

        expect(execute).toHaveBeenCalledWith(expected, { kind: 'user' });
        expect(resolve).not.toHaveBeenCalled();
      });

      it('leaves a request that is not a runner\'s to the approval path', async () => {
        vi.spyOn(h.session, 'outstandingApprovals').mockReturnValue([{ id: 'ap-2', createdAt: '', request: { kind: 'task_start', subject: 'Start #1', scope: 'task_start' } }]);
        const execute = vi.spyOn(h.session, 'execute');
        const resolve = vi.spyOn(h.session, 'resolveApproval').mockReturnValue(true);

        await h.route({ type: 'resolveApproval', id: 'ap-2', granted: true });

        expect(resolve).toHaveBeenCalledWith('ap-2', true);
        expect(execute).not.toHaveBeenCalled();
      });

      it('says so when nothing waits for the answer any more', async () => {
        await h.route({ type: 'resolveApproval', id: 'gone', granted: true });

        expect(showWarningMessage.mock.calls.map((c) => c[0])).toEqual(['Approval is no longer outstanding: it timed out or was already answered.']);
      });
    });

    it('shows the seam\'s refusal of a task that cannot take a message', async () => {
      showWarningMessage.mockClear();

      await h.route({ type: 'sendTaskMessage', taskId: 't1', text: 'hello' });
      await h.route({ type: 'interruptTask', taskId: 't1' });

      expect(showWarningMessage.mock.calls.map((c) => String(c[0]))).toEqual([
        expect.stringContaining('is not running'),
        expect.stringContaining('is not running'),
      ]);
    });
  });

  describe('the run\'s isolated work', () => {
    it('opens the run\'s diff in an editor, and says when there is none', async () => {
      vi.spyOn(h.session, 'reviewRunDiff').mockResolvedValueOnce('diff --git a/x b/x').mockResolvedValueOnce('');
      await h.route({ type: 'isolationAction', action: 'reviewDiff' });
      expect(vscode.workspace.openTextDocument).toHaveBeenCalledWith({ content: 'diff --git a/x b/x', language: 'diff' });

      await h.route({ type: 'isolationAction', action: 'reviewDiff' });
      expect(vscode.window.showInformationMessage).toHaveBeenCalledWith('The isolated run has no changes against its base ref.');
    });

    it('re-shows and saves the plan after an act on it', async () => {
      const resolve = vi.spyOn(h.session, 'resolveConflictAsTask').mockResolvedValue(h.session.planState!);
      await h.route({ type: 'isolationAction', action: 'resolveConflict', taskId: 't1' });
      expect(resolve).toHaveBeenCalledWith('t1');
      expect(h.lastPlan()?.tasks).toHaveLength(2);
      expect(h.deps.persistState).toHaveBeenCalled();
    });
  });

  describe('a handler that rejects', () => {
    it.each([
      ['setPlanner', { type: 'setPlanner', provider: 'openrouter', requestId: 'req-1' }],
      ['setPlannerModel', { type: 'setPlannerModel', modelId: 'some/model' }],
      ['saveRunBlock', { type: 'changeSettings', change: { maxParallel: 2 } }],
      ['setRunnerEnabled', { type: 'setRunnerEnabled', runnerId: 'codex', enabled: true, requestId: 'req-1' }],
    ] as Array<[keyof WebviewRouterDeps['extension'], WebviewToHost]>)(
      'tells the user instead of leaving %s an unhandled rejection',
      async (handler, msg) => {
        vi.mocked(h.deps.extension[handler] as (...args: unknown[]) => unknown).mockRejectedValueOnce(new Error('config write refused'));

        await expect(h.route(msg)).resolves.toBeUndefined();

        expect(h.deps.notifications.error).toHaveBeenCalledWith(expect.stringContaining('config write refused'));
      },
    );

    it.each<['addTask' | 'removeTask', WebviewToHost]>([
      ['addTask', { type: 'addTask', draft: { title: 'Docs', dependencies: [] } }],
      ['removeTask', { type: 'removeTask', taskId: 't2' }],
    ])('tells the user when the session refuses a %s, as it does for an edit', async (method, msg) => {
      showWarningMessage.mockResolvedValue('Remove');
      vi.spyOn(h.session, method).mockRejectedValue(new Error('plan is locked'));

      await expect(h.route(msg)).resolves.toBeUndefined();

      expect(showWarningMessage).toHaveBeenLastCalledWith('plan is locked');
    });
  });

  describe('a held prompt that fails when it is sent on', () => {
    it('is reported too, not left an unhandled rejection', async () => {
      h.deps.chatProvider.conversation.holdPrompt('queued while busy');
      h.deps.getPendingRunners = () => { throw new Error('runner set unreadable'); };

      await h.route({ type: 'sendMessage', text: '/refresh', typed: true });
      await vi.waitFor(() => expect(h.deps.notifications.error).toHaveBeenCalledWith(expect.stringContaining('runner set unreadable')));
    });
  });

  // The context-pause bar's Retry is a planner turn the chat did not send, so
  // nothing in sendChat drains the prompt typed while it ran.
  describe('a prompt held during a Retry compaction', () => {
    it.each([
      ['it lands', () => Promise.resolve(h.session.planState!)],
      ['it fails', () => Promise.reject(new Error('rate limited'))],
    ])('is sent once when %s', async (_case, retry) => {
      vi.spyOn(h.session, 'retryPlannerCompaction').mockImplementation(retry);
      const converse = vi.spyOn(h.session, 'continueConversation').mockResolvedValue(h.session.planState!);
      h.deps.chatProvider.conversation.holdPrompt('typed during the retry');

      await h.route({ type: 'sendSystemCommand', command: 'retryPlannerCompaction' });

      expect(converse).toHaveBeenCalledTimes(1);
      expect(converse).toHaveBeenCalledWith('typed during the retry', { surface: 'vscode' });
    });

    it('stays held while the planner is still busy', async () => {
      vi.spyOn(h.session, 'retryPlannerCompaction').mockResolvedValue(h.session.planState!);
      const converse = vi.spyOn(h.session, 'continueConversation').mockResolvedValue(h.session.planState!);
      h.deps.isGeneratingPlan = () => true;
      h.deps.chatProvider.conversation.holdPrompt('typed during the retry');

      await h.route({ type: 'sendSystemCommand', command: 'retryPlannerCompaction' });

      expect(converse).not.toHaveBeenCalled();
      const holds = h.posts.filter((m): m is Extract<HostToWebview, { type: 'heldPrompts' }> => m.type === 'heldPrompts');
      expect(holds.at(-1)?.prompts).toEqual([{ text: 'typed during the retry' }]);
    });
  });

  describe('chat', () => {
    it('sends a known slash command to the extension, and anything else to the planner', async () => {
      const converse = vi.spyOn(h.session, 'continueConversation').mockResolvedValue(h.session.planState!);

      await h.route({ type: 'sendMessage', text: '/refresh', typed: true });
      await h.route({ type: 'sendMessage', text: '/my-skill do it', typed: true });

      expect(h.deps.extension.slashCommand).toHaveBeenCalledWith('/refresh');
      expect(converse).toHaveBeenCalledWith('/my-skill do it', { surface: 'vscode' });
    });

    it('sends now: a mid-turn message stops the planner turn through forceSendPrompt', async () => {
      const force = vi.spyOn(h.session, 'forceSendPrompt').mockResolvedValue(h.session.planState!);
      h.deps.isGeneratingPlan = () => true;

      await h.route({ type: 'sendMessageNow', text: 'use Postgres instead' });

      expect(force).toHaveBeenCalledWith('use Postgres instead', { surface: 'vscode' });
    });

    it('sends now with no turn running as a plain send', async () => {
      const converse = vi.spyOn(h.session, 'continueConversation').mockResolvedValue(h.session.planState!);
      const force = vi.spyOn(h.session, 'forceSendPrompt').mockResolvedValue(h.session.planState!);
      h.deps.isGeneratingPlan = () => false;

      await h.route({ type: 'sendMessageNow', text: 'a normal reply' });

      expect(force).not.toHaveBeenCalled();
      expect(converse).toHaveBeenCalledWith('a normal reply', { surface: 'vscode' });
    });

    function lastHold(): readonly { text: string }[] | undefined {
      const holds = h.posts.filter((m): m is Extract<HostToWebview, { type: 'heldPrompts' }> => m.type === 'heldPrompts');
      return holds.at(-1)?.prompts;
    }

    it.each([
      ['the composer\'s text last', 'use Postgres', 'one\ntwo\nuse Postgres'],
      ['an empty composer', '', 'one\ntwo'],
    ])('sends now everything held, glued in order, with %s', async (_case, typed, sent) => {
      const force = vi.spyOn(h.session, 'forceSendPrompt').mockResolvedValue(h.session.planState!);
      const converse = vi.spyOn(h.session, 'continueConversation').mockResolvedValue(h.session.planState!);
      h.deps.isGeneratingPlan = () => true;
      h.deps.chatProvider.conversation.holdPrompt('one');
      h.deps.chatProvider.conversation.holdPrompt('two');

      await h.route({ type: 'sendMessageNow', text: typed });

      expect(force.mock.calls).toEqual([[sent, { surface: 'vscode' }]]);
      expect(lastHold()).toEqual([]);
      // Nothing was left held to follow the forced turn.
      expect(converse).not.toHaveBeenCalled();
    });

    it.each([
      ['refused', new Error('the daemon is gone'), ['one\ntwo\nuse Postgres']],
      ['stopped', new PlannerTurnStoppedError(), []],
    ])('gives back what a send now took only when its turn was %s', async (_case, error, unsent) => {
      vi.spyOn(h.session, 'forceSendPrompt').mockRejectedValue(error);
      h.deps.isGeneratingPlan = () => true;
      h.deps.chatProvider.conversation.holdPrompt('one');
      h.deps.chatProvider.conversation.holdPrompt('two');

      await h.route({ type: 'sendMessageNow', text: 'use Postgres' });

      expect(h.posts.flatMap((m) => (m.type === 'promptUnsent' ? [m.text] : []))).toEqual(unsent);
      expect(lastHold()).toEqual([]);
    });

    it('sends nothing now when nothing is held and nothing is typed', async () => {
      const force = vi.spyOn(h.session, 'forceSendPrompt').mockResolvedValue(h.session.planState!);
      h.deps.isGeneratingPlan = () => true;

      await h.route({ type: 'sendMessageNow', text: '' });

      expect(force).not.toHaveBeenCalled();
    });

    it('sends now with no turn running as a plain send of everything held', async () => {
      const converse = vi.spyOn(h.session, 'continueConversation').mockResolvedValue(h.session.planState!);
      const force = vi.spyOn(h.session, 'forceSendPrompt').mockResolvedValue(h.session.planState!);
      h.deps.isGeneratingPlan = () => true;
      h.deps.chatProvider.conversation.holdPrompt('one');
      h.deps.isGeneratingPlan = () => false;

      await h.route({ type: 'sendMessageNow', text: 'two' });

      expect(force).not.toHaveBeenCalled();
      expect(converse.mock.calls.map((c) => c[0])).toEqual(['one\ntwo']);
    });

    it('sends everything held as one message once the turn ends', async () => {
      const converse = vi.spyOn(h.session, 'continueConversation').mockResolvedValue(h.session.planState!);
      h.deps.chatProvider.conversation.holdPrompt('one');
      h.deps.chatProvider.conversation.holdPrompt('two');

      sendNextHeldPrompt(h.deps);

      await vi.waitFor(() => expect(converse.mock.calls.map((c) => c[0])).toEqual(['one\ntwo']));
      expect(lastHold()).toEqual([]);
    });

    it.each([
      [true, ['two']],
      [false, []],
    ])('takes back the newest held prompt, into the composer only when it was empty (%s)', async (toComposer, unsent) => {
      h.deps.chatProvider.conversation.holdPrompt('one');
      h.deps.chatProvider.conversation.holdPrompt('two');

      await h.route({ type: 'unsendPrompt', toComposer });

      expect(lastHold()).toEqual([{ text: 'one' }]);
      expect(h.posts.flatMap((m) => (m.type === 'promptUnsent' ? [m.text] : []))).toEqual(unsent);
    });

    /** A live planner whose replies the test hands back one at a time, keeping each call's message and signal. */
    function heldPlanner() {
      const calls: { message: string; signal?: AbortSignal; finish: (text: string) => void }[] = [];
      const aiService: Partial<IAiService> = {
        hasActiveConversation: () => true,
        continueConversation: (message, _onProgress, signal) => new Promise((resolve) => {
          calls.push({ message, signal, finish: (text) => resolve({ kind: 'message', text, researchLog: [] }) });
        }),
      };
      return { aiService, calls };
    }

    it('holds a prompt sent right after a stop until the stopped turn has unwound, then sends it', async () => {
      const { aiService, calls } = heldPlanner();
      fs.rmSync(h.workspace, { recursive: true, force: true });
      h = harness(aiService);

      const first = h.route({ type: 'sendMessage', text: 'add streaming', typed: true });
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      await h.route({ type: 'stopResearch' });
      expect(calls[0].signal?.aborted).toBe(true);
      await h.route({ type: 'sendMessage', text: 'actually, do this instead', typed: true });

      expect(calls).toHaveLength(1);

      calls[0].finish('Stopped.');
      // The route returns once the turn it released has returned too.
      await vi.waitFor(() => expect(calls).toHaveLength(2));
      expect(calls[1].message).toContain('actually, do this instead');
      calls[1].finish('Done.');
      await first;
    });

    it('a stopped turn unwinding late leaves the turn after it busy and stoppable', async () => {
      const { aiService, calls } = heldPlanner();
      fs.rmSync(h.workspace, { recursive: true, force: true });
      h = harness(aiService);

      const first = h.route({ type: 'sendMessage', text: 'add streaming', typed: true });
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      await h.route({ type: 'stopResearch' });
      await h.route({ type: 'sendMessage', text: 'next', typed: true });
      calls[0].finish('Stopped.');
      await vi.waitFor(() => expect(calls).toHaveLength(2));

      expect(h.deps.isGeneratingPlan()).toBe(true);
      await h.route({ type: 'stopResearch' });
      expect(calls[1].signal?.aborted).toBe(true);
      calls[1].finish('Stopped.');
      await first;
    });
  });

  it.each([
    [{ type: 'ready' }, 'ready', []],
    [{ type: 'refreshModels' }, 'refreshModels', [false]],
    [{ type: 'refreshModels', rediscover: true }, 'refreshModels', [true]],
    [{ type: 'setPlanner', provider: 'codex', requestId: 'req-2' }, 'setPlanner', ['codex']],
    [{ type: 'setPlannerModel', modelId: 'gpt-5', effort: 'high', provider: 'openai' }, 'setPlannerModel', [{ provider: 'openai', model: 'gpt-5', effort: 'high' }]],
    [{ type: 'openTaskLog', taskId: 't1' }, 'openTaskLog', ['t1']],
    [{ type: 'openFile', path: '.ordewell/sessions/s1/tasks/t1/1.patch' }, 'openFile', ['.ordewell/sessions/s1/tasks/t1/1.patch']],
    [{ type: 'setPlanDockHeight', height: 320 }, 'setPlanDockHeight', [320]],
    [{ type: 'changeSettings', change: { run: { wakeUpReadBudget: 20 } } }, 'saveRunBlock', [{ run: { wakeUpReadBudget: 20 } }, expect.any(String)]],
    [{ type: 'setRunnerEnabled', runnerId: 'codex', enabled: false, requestId: 'req-1' }, 'setRunnerEnabled', ['codex', false]],
    [{ type: 'loginPlanner', runner: 'codex' }, 'loginPlanner', ['codex']],
    // No runner is the active planner's login, which the host resolves.
    [{ type: 'loginPlanner' }, 'loginPlanner', [undefined]],
  ] as const)('hands %o to the extension', async (msg, handler, args) => {
    await h.route(msg as WebviewToHost);

    expect(h.deps.extension[handler]).toHaveBeenCalledWith(...args);
  });
});

const signedOut = () => new PlannerNotReadyError({ code: 'signed_out', provider: 'claude-code', label: 'Claude Code', runner: 'claude-code', signIn: { runner: 'claude-code', label: 'Claude Code', login: ['claude', 'auth', 'login'] } });

describe('a message refused before its planner turn began', () => {
  const typed = 'a long careful message';
  const given = (h: ReturnType<typeof harness>) => h.posts.filter((m) => m.type === 'promptUnsent');
  const drawn = (h: ReturnType<typeof harness>) => h.deps.chatProvider.conversation.blocks.flatMap((b) => (b.type === 'message' && b.role === 'user' ? [b.text] : []));
  let h: ReturnType<typeof harness>;

  beforeEach(() => { h = harness(); });
  afterEach(() => { fs.rmSync(h.workspace, { recursive: true, force: true }); });

  /** The window at its welcome, where a message is a new goal. */
  function freshWindow() {
    h.session.reset();
    h.deps.setCurrentPlan({ ...plan(), tasks: [], conversationHistory: [] });
  }

  it('comes back to the composer once, and leaves the chat', async () => {
    vi.spyOn(h.session, 'continueConversation').mockRejectedValue(signedOut());

    await h.route({ type: 'sendMessage', text: typed, typed: true });

    expect(h.posts).toContainEqual(expect.objectContaining({ type: 'showError', code: 'planner_not_ready' }));
    expect(given(h)).toEqual([{ type: 'promptUnsent', text: typed }]);
    expect(drawn(h)).not.toContain(typed);
  });

  it('comes back when it was the first message of a new goal', async () => {
    freshWindow();
    const start = vi.spyOn(h.session, 'startPlanning').mockRejectedValue(signedOut());

    await h.route({ type: 'sendMessage', text: typed, typed: true });

    expect(start).toHaveBeenCalledTimes(1);
    expect(h.posts).toContainEqual(expect.objectContaining({ type: 'showError', code: 'planner_not_ready' }));
    expect(given(h)).toEqual([{ type: 'promptUnsent', text: typed }]);
    expect(drawn(h)).not.toContain(typed);
  });

  it('comes back when no runner is enabled for a new goal', async () => {
    freshWindow();
    h.deps.config = { ...h.deps.config, enabledRunners: [] } as unknown as WebviewRouterDeps['config'];
    const start = vi.spyOn(h.session, 'startPlanning');

    await h.route({ type: 'sendMessage', text: typed, typed: true });

    expect(start).not.toHaveBeenCalled();
    expect(h.posts).toContainEqual({ type: 'showError', error: expect.stringContaining('No runner is enabled') });
    expect(given(h)).toEqual([{ type: 'promptUnsent', text: typed }]);
  });

  it('takes what was held behind it along, instead of sending that into the same refusal', async () => {
    const converse = vi.spyOn(h.session, 'continueConversation').mockRejectedValue(signedOut()).mockImplementationOnce(async () => {
      h.deps.chatProvider.conversation.holdPrompt('and another thing');
      throw signedOut();
    });

    await h.route({ type: 'sendMessage', text: typed, typed: true });

    expect(converse).toHaveBeenCalledTimes(1);
    expect(given(h)).toEqual([{ type: 'promptUnsent', text: `${typed}\nand another thing` }]);
  });

  it('stays in the chat when its turn began and then failed', async () => {
    vi.spyOn(h.session, 'continueConversation').mockRejectedValue(new Error('rate limited'));

    await h.route({ type: 'sendMessage', text: typed, typed: true });

    expect(given(h)).toEqual([]);
    expect(drawn(h)).toContain(typed);
  });
});

/** The Session's own gate, held on the activation probe: nothing here stands in for the refusal. */
describe('messages sent while the planner gate is still asking', () => {
  let h: ReturnType<typeof harness>;
  let answer: (found: PlannerUsability) => void;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const drawn = () => h.deps.chatProvider.conversation.blocks.flatMap((b) => (b.type === 'message' && b.role === 'user' ? [b.text] : []));
  /** The composer once each returned message was put above what it held. */
  const composer = () => h.posts.reduce((text, m) => (m.type === 'promptUnsent' ? [m.text, text].filter(Boolean).join('\n') : text), '');
  async function sent(msg: WebviewToHost) {
    const done = h.route(msg);
    await settle();
    return { done };
  }

  beforeEach(() => {
    h = harness(undefined, fakeConfig({ aiProvider: 'openrouter', apiKey: '', getProviderApiKey: () => '' }));
    resetInstalledPlanner();
    const gate = new Promise<PlannerUsability>((resolve) => { answer = resolve; });
    void detectInstalledPlanner({ plannerUsability: () => gate });
  });
  afterEach(() => {
    h.session.destroy();
    resetInstalledPlanner();
    fs.rmSync(h.workspace, { recursive: true, force: true });
  });

  it.each(['sendMessage', 'holdPrompt'] as const)('holds a second one (%s) behind the first, and gives both back in order', async (type) => {
    const one = await sent({ type: 'sendMessage', text: 'one', typed: true });
    const two = await sent(type === 'sendMessage' ? { type, text: 'two', typed: true } : { type, text: 'two' });
    expect(drawn()).toEqual(['one']);

    answer({ usable: false });
    await Promise.all([one.done, two.done]);

    expect(h.posts.filter((m) => m.type === 'promptUnsent')).toEqual([{ type: 'promptUnsent', text: 'one\ntwo' }]);
    expect(h.posts.filter((m) => m.type === 'showError')).toHaveLength(1);
    expect(drawn()).toEqual([]);
  });

  it.each([['a reply', false], ['a new goal', true]])('gives a Send now back below %s it was sent behind, and leaves neither in the chat', async (_what, fresh) => {
    if (fresh) {
      h.session.reset();
      h.deps.setCurrentPlan({ ...plan(), tasks: [], conversationHistory: [] });
    }
    const one = await sent({ type: 'sendMessage', text: 'one', typed: true });
    const held = await sent({ type: 'holdPrompt', text: 'two' });
    const now = await sent({ type: 'sendMessageNow', text: 'three' });

    answer({ usable: false });
    await Promise.all([one.done, held.done, now.done]);

    expect(composer()).toBe('one\ntwo\nthree');
    expect(drawn()).toEqual([]);
  });

  it('Stop gives back only what was held, and the next message is sent', async () => {
    const one = await sent({ type: 'sendMessage', text: 'one', typed: true });
    await sent({ type: 'holdPrompt', text: 'two' });
    await h.route({ type: 'stopResearch' });
    await one.done;
    expect(composer()).toBe('two');

    const converse = vi.spyOn(h.session, 'continueConversation');
    const next = await sent({ type: 'sendMessage', text: 'next', typed: true });
    expect(converse).toHaveBeenCalledTimes(1);
    answer({ usable: false });
    await next.done;
  });
});

describe('files the composer attached, in a window that holds the session itself', () => {
  // 3x2.png, as core's attachment fixtures hold it.
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVR42mNwaDgAQQxwFgBXFAkBu3uNvAAAAABJRU5ErkJggg==';
  let h: ReturnType<typeof harness>;

  beforeEach(() => {
    showWarningMessage.mockReset();
    h = harness();
  });

  afterEach(() => {
    fs.rmSync(h.workspace, { recursive: true, force: true });
  });

  it('keeps each in the session, then sends the message naming them', async () => {
    const converse = vi.spyOn(h.session, 'continueConversation').mockResolvedValue(h.session.planState!);

    await h.route({ type: 'sendMessage', text: 'this breaks', typed: true, attachments: [{ name: 'shot.png', mime: 'image/png', data: PNG }] });

    const [kept] = converse.mock.calls[0][1]!.attachments!;
    expect(converse).toHaveBeenCalledWith('this breaks', { surface: 'vscode', attachments: [kept] });
    expect(kept).toMatchObject({ name: 'shot.png', mime: 'image/png', width: 3, height: 2, kind: 'image' });
    expect(h.session.attachedFiles([kept])).toEqual([kept]);
  });

  it('sends nothing when the session refuses a file, and gives the words back', async () => {
    const converse = vi.spyOn(h.session, 'continueConversation').mockResolvedValue(h.session.planState!);

    await h.route({ type: 'sendMessage', text: 'this breaks', typed: true, attachments: [{ name: 'fake.png', mime: 'image/png', data: btoa('%PDF-1.3\n') }] });

    expect(converse).not.toHaveBeenCalled();
    expect(h.posts).toContainEqual({ type: 'promptUnsent', text: 'this breaks' });
  });

  it('gives the files back with a message the planner refused before its turn began', async () => {
    vi.spyOn(h.session, 'continueConversation').mockRejectedValue(signedOut());

    await h.route({ type: 'sendMessage', text: 'this breaks', typed: true, attachments: [{ name: 'shot.png', mime: 'image/png', data: PNG }] });

    expect(h.posts).toContainEqual({ type: 'promptUnsent', text: 'this breaks', attachments: [expect.objectContaining({ name: 'shot.png' })] });
  });

  it('removes the session\'s attachments once asked, and redraws the chat from its transcript', async () => {
    const kept = h.session.attach({ name: 'shot.png', mime: 'image/png', bytes: Buffer.from(PNG, 'base64') });
    h.session.planState!.conversationHistory!.push({ role: 'user', content: 'this breaks', timestamp: '2026-01-01T00:00:02Z', attachments: [kept] });
    showWarningMessage.mockResolvedValue('Remove attachments');

    await h.route({ type: 'removeAttachments' });

    expect(h.session.planState!.conversationHistory!.at(-1)).toMatchObject({ content: 'this breaks\n[image removed: shot.png]' });
    expect(() => h.session.attachedFiles([kept])).toThrow(/not in this session/);
    const drawn = h.deps.chatProvider.conversation.blocks.filter((b) => b.type === 'message' && b.role === 'user');
    expect(drawn.at(-1)).toMatchObject({ text: 'this breaks\n[image removed: shot.png]' });
  });

  it('removes nothing when the person says no', async () => {
    const kept = h.session.attach({ name: 'shot.png', mime: 'image/png', bytes: Buffer.from(PNG, 'base64') });
    showWarningMessage.mockResolvedValue(undefined);

    await h.route({ type: 'removeAttachments' });

    expect(h.session.attachedFiles([kept])).toEqual([kept]);
  });
});

describe('a restored plan the Session could not load', () => {
  let h: ReturnType<typeof harness>;

  beforeEach(() => {
    showWarningMessage.mockReset();
    h = harness();
    h.session.reset();
    // Its tasks run on a runner its own list does not have, so the Session refuses it.
    saveState({ ...plan(), runners: ['codex'] }, h.workspace, 's-old');
    h.deps.setCurrentPlan({ ...plan(), tasks: [] });
    restoreState({ ...h.deps, workspaceRoot: () => h.workspace, seedRunners: () => {}, warn: () => {} });
    expect(h.session.planState).toBeNull();
    expect(h.lastPlan()?.tasks.map((t) => t.id)).toEqual(['t1', 't2']);
    h.posts.length = 0;
  });
  afterEach(() => {
    fs.rmSync(h.workspace, { recursive: true, force: true });
  });

  it.each<[string, WebviewToHost]>([
    ['a refused edit', { type: 'editTask', taskId: 't1', edit: { kind: 'prompt', prompt: 'x' } }],
    ['a declined Discard', { type: 'isolationAction', action: 'discard' }],
  ])('stays on screen, and to restore again, after %s', async (_, message) => {
    showWarningMessage.mockResolvedValue(undefined);

    await h.route(message);

    expect(h.posts).not.toContainEqual({ type: 'setState', state: 'empty' });
    expect(h.lastPlan()?.tasks.map((t) => t.id)).toEqual(['t1', 't2']);
    expect(loadState(h.workspace)).toMatchObject({ sessionId: 's-old', plan: { tasks: [{ id: 't1' }, { id: 't2' }] } });
    // The Session's own id is not this plan's: a save under it would list the plan twice.
    expect(h.deps.persistState).not.toHaveBeenCalled();
    expect(h.deps.saveCurrentSession).not.toHaveBeenCalled();
  });
});

describe('a Runners pill switched on just before the first goal', () => {
  it('still says why it was refused, though the goal gave the session a new id', async () => {
    const h = harness({ hasActiveConversation: () => false, startConversation: () => new Promise(() => {}) });
    try {
      h.session.reset();
      const before = h.session.sessionId;
      let refuse!: (reason: Error) => void;
      vi.mocked(h.deps.extension.setRunnerEnabled).mockReturnValue(new Promise((_, reject) => { refuse = reject; }));

      const pill = h.route({ type: 'setRunnerEnabled', runnerId: 'codex', enabled: true, requestId: 'q1' });
      void h.session.startPlanning('build me a parser', ['claude-code']).catch(() => {});
      await vi.waitFor(() => expect(h.session.sessionId).not.toBe(before));
      refuse(new Error('Codex is not signed in.'));
      await pill;

      expect(h.deps.notifications.error).toHaveBeenCalledWith('Ordewell: Codex is not signed in.');
      expect(h.posts).toContainEqual({ type: 'runnerChoiceSaved', requestId: 'q1', runnerId: 'codex', enabled: false });
      expect(h.deps.extension.runnersSettled).toHaveBeenCalledTimes(1);
    } finally {
      h.session.reset();
      fs.rmSync(h.workspace, { recursive: true, force: true });
    }
  });
});
