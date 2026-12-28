import { describe, it, expect } from 'vitest';
import { RUN_SETTINGS_DEFAULTS, type ExecutionCommand } from '@ordewell/core';
import { ChatRouter, type ChatHostPort } from '../ChatRouter';
import type { ChatTurn, SessionPort, TurnOutcome } from '../ChatSessionHost';
import { ConversationViewHost } from '../ConversationViewHost';
import type { ChildPlanPort } from '../WebviewHandler';
import type { HostToWebview, WebviewToHost } from '../../protocol';

type Call = [string, ...unknown[]];

/**
 * A chat host the test drives. Every port method records its call; the
 * session answers each planner turn with what `answer` returns, and is busy
 * while `state.busy` says a turn is open.
 */
function harness(options: { children?: boolean; answer?: (text: string, turn: ChatTurn) => TurnOutcome; port?: Partial<ChatHostPort> } = {}) {
  const posts: HostToWebview[] = [];
  const conversation = new ConversationViewHost((msg) => posts.push(msg));
  const calls: Call[] = [];
  const turns: { text: string; turn: ChatTurn }[] = [];
  const executed: ExecutionCommand[] = [];
  const failures: { what: string; error: string }[] = [];
  const state = { busy: false, slashFails: undefined as string | undefined };
  const record = (name: string) => (...args: unknown[]) => { calls.push([name, ...args]); };
  const recordAsync = (name: string) => async (...args: unknown[]) => { calls.push([name, ...args]); };

  const session: SessionPort = {
    generating: () => state.busy,
    answering: () => false,
    converse: async (text, turn) => {
      turns.push({ text, turn });
      return options.answer?.(text, turn) ?? { ok: true };
    },
    tasks: () => [],
    sessionId: () => 's1',
    advancesOnItsOwn: () => false,
    mergeGate: async () => [],
    revertPreview: async () => ({ revertible: true, tasks: [] }),
    execute: async (command) => { executed.push(command); },
    ask: async (request) => request.choices[0]?.id ?? null,
    starting: async (start) => { await start(); },
    refuse: (error) => { failures.push({ what: 'refused', error: String(error) }); },
    executePlan: async (requestId) => { calls.push(['executePlan', requestId]); },
    stopped: () => {},
    cancelPlannerResend: async () => {},
    retryPlannerCompaction: async () => { calls.push(['retryPlannerCompaction']); },
    settled: () => {},
    handoff: () => undefined,
    isExecuting: () => false,
    mergeCall: () => async () => ({ kind: 'done' }),
  };

  const children: ChildPlanPort = {
    refresh: recordAsync('children.refresh'),
    open: recordAsync('children.open'),
    close: record('children.close'),
    message: async (...args) => { calls.push(['children.message', ...args]); return 'queued'; },
    answer: recordAsync('children.answer'),
    show: async () => {},
    openTaskLog: recordAsync('children.openTaskLog'),
  };
  const outcome = (name: string) => async (...args: unknown[]) => { calls.push([name, ...args]); return { ok: true as const, message: '' }; };
  const edit = (name: string) => async (...args: unknown[]) => { calls.push([name, ...args.filter((arg) => arg !== undefined)]); return {}; };
  const port: ChatHostPort = {
    planMoved: () => {},
    redraw: record('redraw'),
    reviewDiff: record('reviewDiff'),
    session: {
      id: 's1', awaitsCheckpoint: () => true, execute: outcome('session.execute'), answerEscalation: outcome('session.answerEscalation'), decideApproval: outcome('session.decideApproval'),
      cardEdit: edit('session.cardEdit'), addTask: edit('session.addTask'), removeTask: edit('session.removeTask'),
      reviewRunDiff: async () => '', discardRun: recordAsync('session.discardRun'), cleanupRun: recordAsync('session.cleanupRun'), resolveConflict: recordAsync('session.resolveConflict'),
      removeAttachments: async () => { calls.push(['session.removeAttachments']); return { tasks: [] } as never; }, stopPlanner: async () => { calls.push(['session.stopPlanner']); return { texts: [] }; },
      invokeTaskCommand: recordAsync('session.invokeTaskCommand'), taskLogAttempts: async (taskId) => { calls.push(['session.taskLogAttempts', taskId]); return []; }, taskLog: async () => [],
    },
    post: (msg) => { posts.push(msg); },
    ready: record('ready'),
    refreshModels: record('refreshModels'),
    lookForAgents: record('lookForAgents'),
    slashCommand: async (text) => {
      calls.push(['slashCommand', text]);
      if (state.slashFails) throw new Error(state.slashFails);
    },
    newSession: record('newSession'),
    readLastGoal: record('readLastGoal'),
    openSession: recordAsync('openSession'),
    setPlanner: recordAsync('setPlanner'),
    setPlannerModel: recordAsync('setPlannerModel'),
    setRunnerEnabled: async (runnerId, enabled) => { calls.push(['setRunnerEnabled', runnerId, enabled]); return enabled; },
    runnerOn: () => false,
    runnersSettled: () => {},
    runBlock: async () => ({ autonomous: true, run: { ...RUN_SETTINGS_DEFAULTS }, maxParallel: 3 }),
    saveRunBlock: async (change) => { calls.push(['saveRunBlock', change]); return { autonomous: true, run: { ...RUN_SETTINGS_DEFAULTS }, maxParallel: 3 }; },
    showRunBlock: () => {},
    loginPlanner: recordAsync('loginPlanner'),
    openTaskLog: record('openTaskLog'),
    openFile: record('openFile'),
    lookAtAttachment: async (sha256) => { calls.push(['lookAtAttachment', sha256]); return { mime: 'image/jpeg', data: 'AAAA' }; },
    openAttachment: record('openAttachment'),
    openLink: record('openLink'),
    setPlanDockHeight: record('setPlanDockHeight'),
    ...(options.children ? { children } : {}),
    ...options.port,
    failed: (what, error) => { failures.push({ what, error: error instanceof Error ? error.message : String(error) }); },
  };
  const router = new ChatRouter(conversation, session, port);
  /** The user's lines as the chat draws them, in order. */
  const userLines = () => conversation.blocks.flatMap((b) => (b.type === 'message' && b.role === 'user' ? [b.text] : []));
  const held = () => posts.filter((m): m is Extract<HostToWebview, { type: 'heldPrompts' }> => m.type === 'heldPrompts').at(-1)?.prompts ?? [];
  return { router, calls, turns, executed, failures, state, posts, conversation, userLines, held, route: (msg: WebviewToHost) => router.route(msg) };
}

describe('ChatRouter: files of messages', () => {
  const SHA = 'a'.repeat(64);

  it('answers a look at a picture by its hash, and with none when the read fails', async () => {
    const h = harness();
    await h.route({ type: 'lookAtAttachment', sha256: SHA });
    expect(h.posts.at(-1)).toEqual({ type: 'attachmentPicture', sha256: SHA, picture: { mime: 'image/jpeg', data: 'AAAA' } });

    const away = harness({ port: { lookAtAttachment: async () => { throw new Error('The daemon is away.'); } } });
    await away.route({ type: 'lookAtAttachment', sha256: SHA });
    expect(away.posts).toEqual([{ type: 'attachmentPicture', sha256: SHA }]);
    expect(away.failures).toEqual([]);
  });

  it('has the host open one', async () => {
    const h = harness();
    const file = { name: 'shot.png', kind: 'image' as const, sha256: SHA };
    await h.route({ type: 'openAttachment', file });
    expect(h.calls).toEqual([['openAttachment', file]]);
  });
});

describe('ChatRouter: the chat\'s prompts', () => {
  it('sends a typed message to the planner and draws it as the user\'s', async () => {
    const h = harness();
    await h.route({ type: 'sendMessage', text: 'add a --json flag', typed: true, runners: ['codex'] });
    expect(h.turns).toEqual([{ text: 'add a --json flag', turn: { now: false, runners: ['codex'] } }]);
    expect(h.userLines()).toEqual(['add a --json flag']);
  });

  it('runs a built-in slash command on the host, trimmed, never as a prompt and never drawn', async () => {
    const h = harness();
    await h.route({ type: 'sendMessage', text: ' /key-set openai sk-secret ', typed: true });
    expect(h.calls).toEqual([['slashCommand', '/key-set openai sk-secret']]);
    expect(h.turns).toEqual([]);
    expect(h.userLines()).toEqual([]);
  });

  it('sends text that only ends in a built-in\'s name to the planner, since a command starts with /', async () => {
    const h = harness();
    await h.route({ type: 'sendMessage', text: 'xhelp', typed: true });
    expect(h.turns.map((t) => t.text)).toEqual(['xhelp']);
    expect(h.calls).toEqual([]);
    await h.route({ type: 'sendMessageNow', text: 'xsettings' });
    expect(h.turns.map((t) => t.text)).toEqual(['xhelp', 'xsettings']);
    expect(h.calls).toEqual([]);
  });

  // The drift this router fixed: the desktop app refused a button's slash
  // command it did not answer itself ("not available in the desktop app yet"),
  // where VS Code sent it to the planner, which resolves a skill's `/name`.
  it('sends a button\'s slash command the host does not answer to the planner, undrawn, as a skill invocation', async () => {
    const h = harness();
    await h.route({ type: 'sendMessage', text: '/review-pr 42' });
    expect(h.turns).toEqual([{ text: '/review-pr 42', turn: { now: false } }]);
    expect(h.userLines()).toEqual([]);
    expect(h.failures).toEqual([]);
  });

  it('runs a button\'s built-in slash command on the host, as typed ones are', async () => {
    const h = harness();
    await h.route({ type: 'sendMessage', text: '/key-set google' });
    await h.route({ type: 'sendMessage', text: '/sessions' });
    expect(h.calls).toEqual([['slashCommand', '/key-set google'], ['slashCommand', '/sessions']]);
    expect(h.turns).toEqual([]);
  });

  it('sends what was held once a slash command returns, since a command can be a planner turn of its own', async () => {
    const h = harness();
    h.conversation.holdPrompt('typed during /compact');
    await h.route({ type: 'sendMessage', text: '/compact', typed: true });
    expect(h.turns.map((t) => t.text)).toEqual(['typed during /compact']);
  });

  it('says a slash command that failed, and still sends what was held', async () => {
    const h = harness();
    h.state.slashFails = 'no terminal';
    h.conversation.holdPrompt('held');
    await h.route({ type: 'sendMessage', text: '/login', typed: true });
    expect(h.failures).toEqual([{ what: 'slash command "/login"', error: 'no terminal' }]);
    expect(h.turns.map((t) => t.text)).toEqual(['held']);
  });

  it('sends Try Again\'s message as it was, without drawing it a second time', async () => {
    const h = harness();
    await h.route({ type: 'sendMessage', text: 'add a login page', typed: true });
    await h.route({ type: 'sendMessage', text: 'add a login page', typed: true, again: true });
    expect(h.turns.map((t) => t.text)).toEqual(['add a login page', 'add a login page']);
    expect(h.userLines()).toEqual(['add a login page']);
  });

  it('holds a prompt typed during a turn, and sends it as typed when the turn has ended since', async () => {
    const h = harness();
    h.state.busy = true;
    await h.route({ type: 'holdPrompt', text: 'and tests' });
    expect(h.held()).toEqual([{ text: 'and tests' }]);
    expect(h.turns).toEqual([]);

    h.state.busy = false;
    await h.route({ type: 'holdPrompt', text: '/refresh' });
    expect(h.calls).toEqual([['slashCommand', '/refresh']]);
  });

  it('takes back the newest held prompt, to the composer when it was empty', async () => {
    const h = harness();
    h.state.busy = true;
    await h.route({ type: 'holdPrompt', text: 'first' });
    await h.route({ type: 'holdPrompt', text: 'second' });
    await h.route({ type: 'unsendPrompt', toComposer: true });
    expect(h.held()).toEqual([{ text: 'first' }]);
    expect(h.posts).toContainEqual({ type: 'promptUnsent', text: 'second' });
  });

  it('sends now: everything held and the draft as one forced turn', async () => {
    const h = harness();
    h.state.busy = true;
    await h.route({ type: 'holdPrompt', text: 'one' });
    await h.route({ type: 'sendMessageNow', text: 'two' });
    expect(h.turns).toEqual([{ text: 'one\ntwo', turn: { now: true } }]);
  });

  it('runs a built-in sent now on the host, without stopping the turn', async () => {
    const h = harness();
    h.state.busy = true;
    await h.route({ type: 'sendMessageNow', text: '/settings' });
    expect(h.calls).toEqual([['slashCommand', '/settings']]);
    expect(h.turns).toEqual([]);
  });

  it('sends a system command to the session, then what was held', async () => {
    const h = harness();
    h.conversation.holdPrompt('typed during the retry');
    await h.route({ type: 'sendSystemCommand', command: 'retryPlannerCompaction' });
    expect(h.calls).toEqual([['retryPlannerCompaction']]);
    expect(h.turns.map((t) => t.text)).toEqual(['typed during the retry']);
  });

  it('draws a note the chat raised as the system\'s', async () => {
    const h = harness();
    await h.route({ type: 'addNote', text: 'Inbox off.' });
    expect(h.conversation.blocks).toContainEqual(expect.objectContaining({ type: 'message', role: 'system', text: 'Inbox off.' }));
  });

  it('releases what was held when a turn the chat did not send returns', async () => {
    const h = harness();
    h.conversation.holdPrompt('after the palette compaction');
    await h.router.release();
    expect(h.turns.map((t) => t.text)).toEqual(['after the palette compaction']);
  });
});

describe('ChatRouter: what the host answers', () => {
  it.each<[string, WebviewToHost, Call[]]>([
    ['ready', { type: 'ready' }, [['ready']]],
    ['refreshModels', { type: 'refreshModels' }, [['refreshModels', false]]],
    ['refreshModels asked for by the user', { type: 'refreshModels', rediscover: true }, [['refreshModels', true]]],
    ['lookForAgents', { type: 'lookForAgents' }, [['lookForAgents']]],
    ['loginPlanner', { type: 'loginPlanner', runner: 'codex' }, [['loginPlanner', 'codex']]],
    ['setPlanner', { type: 'setPlanner', provider: 'claude-code', requestId: 'p1' }, [['setPlanner', 'claude-code']]],
    ['setPlannerModel', { type: 'setPlannerModel', modelId: 'm', effort: 'high', provider: 'anthropic' }, [['setPlannerModel', { provider: 'anthropic', model: 'm', effort: 'high' }]]],
    ['setRunnerEnabled', { type: 'setRunnerEnabled', runnerId: 'codex', enabled: true, requestId: 'q1' }, [['setRunnerEnabled', 'codex', true]]],
    ['changeSettings', { type: 'changeSettings', change: { maxParallel: 2 } }, [['saveRunBlock', { maxParallel: 2 }]]],
    ['openTaskLog', { type: 'openTaskLog', taskId: 't1' }, [['openTaskLog', 't1']]],
    ['openFile', { type: 'openFile', path: '.ordewell/patch.diff' }, [['openFile', '.ordewell/patch.diff']]],
    ['openLink', { type: 'openLink', url: 'https://example.com' }, [['openLink', 'https://example.com']]],
    ['setPlanDockHeight', { type: 'setPlanDockHeight', height: 240 }, [['setPlanDockHeight', 240]]],
  ])('hands %s to the host', async (_kind, msg, expected) => {
    const h = harness();
    await h.route(msg);
    expect(h.calls).toEqual(expected);
    expect(h.failures).toEqual([]);
  });

  // What they do and answer is the handler's: WebviewHandler.test.ts.
  it.each<[string, WebviewToHost, Call]>([
    ['answerCheckpoint', { type: 'answerCheckpoint', answerId: 'a1', taskId: 't1', approved: false, reason: 'not yet' }, ['session.execute', { command: 'answer_checkpoint', task: 't1', answer: 'reject', reason: 'not yet' }]],
    ['answerEscalation', { type: 'answerEscalation', requestId: 'r1', id: 'e1', option: 'retry' }, ['session.answerEscalation', 'e1', 'retry', undefined, undefined]],
    ['resolveApproval', { type: 'resolveApproval', id: 'ap1', granted: true }, ['session.decideApproval', 'ap1', true]],
    ['sendTaskMessage', { type: 'sendTaskMessage', taskId: 't1', text: 'use zod' }, ['session.execute', { command: 'message_task', task: 't1', text: 'use zod' }]],
    ['sendTaskMessageNow', { type: 'sendTaskMessageNow', taskId: 't1', text: 'now' }, ['session.execute', { command: 'message_task', task: 't1', text: 'now', force: true }]],
    ['removeQueuedTaskMessage', { type: 'removeQueuedTaskMessage', taskId: 't1', id: 'q' }, ['session.execute', { command: 'remove_queued', task: 't1', id: 'q' }]],
    ['sendQueuedTaskMessageNow', { type: 'sendQueuedTaskMessageNow', taskId: 't1', id: 'q' }, ['session.execute', { command: 'force_send_queued', task: 't1', id: 'q' }]],
    ['interruptTask', { type: 'interruptTask', taskId: 't1' }, ['session.execute', { command: 'interrupt_task', task: 't1' }]],
    ['editTask', { type: 'editTask', taskId: 't1', edit: { kind: 'prompt', prompt: 'p' }, revision: 'r1' }, ['session.cardEdit', 't1', { kind: 'prompt', prompt: 'p' }, 'r1']],
    ['removeTask', { type: 'removeTask', taskId: 't1' }, ['session.removeTask', 't1']],
    ['addTask', { type: 'addTask', draft: { title: 'Docs', dependencies: [] } }, ['session.addTask', { title: 'Docs', description: 'Docs', prompt: 'Docs', type: 'ai', dependencies: [] }]],
    ['stopResearch', { type: 'stopResearch' }, ['session.stopPlanner']],
    ['isolationAction', { type: 'isolationAction', action: 'resolveConflict', taskId: 't1' }, ['session.resolveConflict', 't1']],
    ['getTaskCommands', { type: 'getTaskCommands', taskId: 't1' }, ['session.taskLogAttempts', 't1']],
    ['invokeTaskCommand', { type: 'invokeTaskCommand', taskId: 't1', name: 'model', args: 'opus' }, ['session.invokeTaskCommand', 't1', 'model', 'opus']],
  ])('hands %s to the handler, over the host\'s session', async (_kind, msg, call) => {
    const h = harness();
    await h.route(msg);
    expect(h.calls).toEqual([call]);
    expect(h.failures).toEqual([]);
  });

  it('starts a new session, then reads the child plans again where the host shows them', async () => {
    const withChildren = harness({ children: true });
    await withChildren.route({ type: 'newSession' });
    expect(withChildren.calls).toEqual([['newSession'], ['children.refresh']]);

    const without = harness();
    await without.route({ type: 'newSession' });
    expect(without.calls).toEqual([['newSession']]);
  });

  const answer = { type: 'answerChildCheckpoint', answerId: 'c1', childId: 'k1', taskId: 't1', question: 'ok?', answer: 'approve' } as const;
  it.each<[string, WebviewToHost, Call]>([
    ['refreshChildren', { type: 'refreshChildren' }, ['children.refresh']],
    ['openChild', { type: 'openChild', childId: 'k1' }, ['children.open', 'k1']],
    ['closeChild', { type: 'closeChild' }, ['children.close']],
    ['messageChild', { type: 'messageChild', childId: 'k1', text: 'hi' }, ['children.message', 'k1', 'hi']],
    ['answerChildCheckpoint', answer, ['children.answer', answer]],
    ['openChildTaskLog', { type: 'openChildTaskLog', childId: 'k1', taskId: 't1' }, ['children.openTaskLog', 'k1', 't1']],
  ])('hands %s to the host\'s child plans, and drops it where the host shows none', async (_kind, msg, expected) => {
    const withChildren = harness({ children: true });
    await withChildren.route(msg);
    expect(withChildren.calls).toEqual([expected]);

    const without = harness();
    await without.route(msg);
    expect(without.calls).toEqual([]);
    expect(without.failures).toEqual([]);
  });

  it('says a message whose handling threw, and never rejects', async () => {
    const h = harness({ port: { setPlanner: async () => { throw new Error('config write refused'); } } });
    await expect(h.route({ type: 'setPlanner', provider: 'x', requestId: 'p' })).resolves.toBeUndefined();
    expect(h.failures).toEqual([{ what: 'setPlanner', error: 'config write refused' }]);
  });
});
