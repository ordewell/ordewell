import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createTask, type LegacyPlanState } from '../../models/Task';
import type { Attachment } from '../../models/Attachment';
import type { IRunner } from '../../interfaces/IRunner';
import { FakeRunnerSession } from '../../testing';
import * as sessionStore from '../../utils/sessionStore';
import { attachmentFile, storeAttachment } from '../../utils/attachmentStore';
import type { ConversationRequest, ConversationTurn, IAiService } from '../AiService';
import type { TurnFile } from '../harness/turnFiles';
import { closeSessions, makeSession, scriptedPlanner, taskOf } from './sessionTestKit';

/*
 * The files a user sends reach the planner with the message they came with,
 * and a task the planner hands one to reaches its runner with where it is, to
 * read it in place.
 */

const GOAL = 'build me a parser';
const FIXTURES = path.join(__dirname, '../../models/__tests__/fixtures/attachments');

const reply = (text: string): ConversationTurn => ({ kind: 'message', text, researchLog: [] });
const signal = () => ({ signal: new AbortController().signal });

function plannedDialogue(): LegacyPlanState {
  return {
    tasks: [createTask({ id: 't1', order: 1, title: 'Parse JSON', prompt: 'do it', assignedRunner: 'claude-code' })],
    generatedAt: '2026-01-01T00:00:00Z',
    status: 'approved',
    runners: ['claude-code'],
    lastUpdated: '2026-01-01T00:00:00Z',
    conversationHistory: [
      { role: 'user', content: GOAL, timestamp: '2026-01-01T00:00:00Z' },
      { role: 'assistant', content: 'Plan generated with 1 task.', timestamp: '2026-01-01T00:00:01Z', kind: 'plan_generated' },
    ],
    researchLog: [],
  };
}

function spyRunner(): IRunner & { spawn: ReturnType<typeof vi.fn> } {
  return {
    spawn: vi.fn().mockImplementation((opts: { taskId: string }) => Promise.resolve(new FakeRunnerSession(`term-${opts.taskId}`, opts.taskId))),
    stop: vi.fn(),
    stopAll: vi.fn(),
    activeCount: 0,
  } as unknown as IRunner & { spawn: ReturnType<typeof vi.fn> };
}

const aiTask = (id: string, more: Record<string, unknown> = {}) => ({
  id, order: 1, title: `Fix ${id}`, description: id, type: 'ai', prompt: `fix ${id}`, sliceType: 'AFK', autonomy: 'AFK', dependencies: [], ...more,
});

describe('the files a message was sent with, to the planner', () => {
  let workspace: string;

  beforeEach(() => {
    workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-attach-planner-')));
  });

  afterEach(async () => {
    await closeSessions();
    vi.restoreAllMocks();
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  function stored(sessionId: string, fixture: string, mime: string): Attachment {
    return storeAttachment({ baseDir: workspace, sessionId }, { name: fixture, mime, bytes: fs.readFileSync(path.join(FIXTURES, fixture)) });
  }

  function loaded(aiService: Partial<IAiService>) {
    const session = makeSession({ saveSession: sessionStore.saveSession, aiService });
    sessionStore.saveSession(plannedDialogue(), GOAL, workspace, 'session-original');
    session.loadPlan(sessionStore.loadSession('session-original', workspace)!.plan, GOAL, workspace, { sessionId: 'session-original' });
    return session;
  }

  it('hands a message\'s files to the planner beside it, each named by the id a task takes it by', async () => {
    const continueConversation = vi.fn().mockResolvedValue(reply('A red border.'));
    const session = loaded({ hasActiveConversation: () => true, continueConversation });
    const image = stored('session-original', '3x2.png', 'image/png');
    const place = { baseDir: workspace, sessionId: 'session-original' };

    await session.continueConversation('what is wrong in this screenshot', { attachments: [image] });

    expect(continueConversation).toHaveBeenCalledTimes(1);
    const [said, , , files] = continueConversation.mock.calls[0] as [string, unknown, unknown, TurnFile[] | undefined];
    expect(files).toEqual([{ kind: 'image', mime: 'image/png', path: attachmentFile(place, image), name: '3x2.png', width: 3, height: 2 }]);
    expect(fs.existsSync(files![0].path)).toBe(true);
    expect(said).toContain('what is wrong in this screenshot');
    expect(said).toContain(`- 3x2.png (image, 3x2), id ${image.id}`);
  });

  it('hands none with a message that has none', async () => {
    const continueConversation = vi.fn().mockResolvedValue(reply('Fine.'));
    const session = loaded({ hasActiveConversation: () => true, continueConversation });

    await session.continueConversation('anything else?');

    expect(continueConversation.mock.calls[0]).toHaveLength(3);
    expect(continueConversation.mock.calls[0][0]).not.toContain('Files sent with this message');
  });

  it('opens a replay with the new message\'s files, and names an earlier message\'s by id and where it is on disk', async () => {
    const requests: ConversationRequest[] = [];
    const session = loaded({
      hasActiveConversation: () => false,
      restart: () => undefined,
      startConversation: async (req) => { requests.push(req); return reply('Seen.'); },
    });
    const earlier = stored('session-original', 'one-page.pdf', 'application/pdf');
    const image = stored('session-original', '3x2.png', 'image/png');
    const place = { baseDir: workspace, sessionId: 'session-original' };
    const plan = session.planState!;
    plan.conversationHistory!.push({ role: 'user', content: 'per this spec', timestamp: '2026-01-01T00:00:02Z', attachments: [earlier] });
    plan.conversationHistory!.push({ role: 'assistant', content: 'Read it.', timestamp: '2026-01-01T00:00:03Z' });
    sessionStore.saveSession(plan, GOAL, workspace, 'session-original');
    session.loadPlan(sessionStore.loadSession('session-original', workspace)!.plan, GOAL, workspace, { sessionId: 'session-original' });

    await session.continueConversation('and this screen', { attachments: [image] });

    expect(requests).toHaveLength(1);
    expect(requests[0].initialFiles?.map((f) => f.path)).toEqual([attachmentFile(place, image)]);
    expect(requests[0].initialMessage).toContain(`id ${image.id}`);
    const replayed = requests[0].priorHistory!.find((m) => m.content.startsWith('per this spec'))!;
    expect(replayed.content).toContain(`- one-page.pdf (PDF), id ${earlier.id}, on disk at ${attachmentFile(place, earlier)}`);
  });

  it('names an earlier message\'s file that is no longer on disk, as a trim leaves it, as removed in a replay, with no path or id', async () => {
    const requests: ConversationRequest[] = [];
    const session = loaded({
      hasActiveConversation: () => false,
      restart: () => undefined,
      startConversation: async (req) => { requests.push(req); return reply('Seen.'); },
    });
    const earlier = stored('session-original', 'one-page.pdf', 'application/pdf');
    const place = { baseDir: workspace, sessionId: 'session-original' };
    const plan = session.planState!;
    plan.conversationHistory!.push({ role: 'user', content: 'per this spec', timestamp: '2026-01-01T00:00:02Z', attachments: [earlier] });
    plan.conversationHistory!.push({ role: 'assistant', content: 'Read it.', timestamp: '2026-01-01T00:00:03Z' });
    sessionStore.saveSession(plan, GOAL, workspace, 'session-original');
    session.loadPlan(sessionStore.loadSession('session-original', workspace)!.plan, GOAL, workspace, { sessionId: 'session-original' });
    // A trim takes the attachments folder and leaves the transcript naming its files.
    fs.rmSync(path.dirname(attachmentFile(place, earlier)), { recursive: true, force: true });

    await session.continueConversation('go on');

    const replayed = requests[0].priorHistory!.find((m) => m.content.startsWith('per this spec'))!;
    expect(replayed.content).toContain('- one-page.pdf (PDF), removed:');
    expect(replayed.content).not.toContain(attachmentFile(place, earlier));
    expect(replayed.content).not.toContain(earlier.id);
  });

  it('opens the planner with the files the goal was sent with, where the session it opens keeps them', async () => {
    const requests: ConversationRequest[] = [];
    const session = makeSession({
      aiService: { hasActiveConversation: () => false, reset() {}, restart() {}, startConversation: async (req) => { requests.push(req); return reply('Seen.'); } },
      workspaceRoot: () => workspace,
    });
    const image = stored(session.sessionId, '3x2.png', 'image/png');

    await session.startPlanning(GOAL, ['claude-code'], { attachments: [image] });

    const place = { baseDir: workspace, sessionId: session.sessionId };
    expect(requests[0].initialFiles).toEqual([expect.objectContaining({ kind: 'image', path: attachmentFile(place, image), name: '3x2.png' })]);
    expect(fs.existsSync(requests[0].initialFiles![0].path)).toBe(true);
    expect(requests[0].initialMessage).toContain(`id ${image.id}`);
  });
});

describe('a file the planner hands to a task', () => {
  let workspace: string;

  beforeEach(() => {
    workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-attach-task-')));
  });

  afterEach(async () => {
    await closeSessions();
    vi.restoreAllMocks();
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  it('is kept on the task, and its runner is told where it is', async () => {
    const sent: Attachment[] = [];
    const answers: { text: string; isError?: boolean }[] = [];
    const planner = scriptedPlanner([async (tools) => {
      answers.push(await tools.submitPlan!({ tasks: [aiTask('a', { attachments: [sent[0].id] }), aiTask('b', { order: 2 })] as never }, signal()));
    }]);
    const runner = spyRunner();
    const session = makeSession({ aiService: planner.service, runner, workspaceRoot: () => workspace, modelResolver: { modelsForRunners: vi.fn().mockResolvedValue({}) } });
    const image = storeAttachment({ baseDir: workspace, sessionId: session.sessionId }, { name: 'shot.png', mime: 'image/png', bytes: fs.readFileSync(path.join(FIXTURES, '3x2.png')) });
    sent.push(image);

    await session.startPlanning(GOAL, ['claude-code'], { attachments: [image] });

    expect(answers[0]?.isError).toBeFalsy();
    expect(taskOf(session, 'a')?.attachments).toEqual([image]);
    expect(taskOf(session, 'b')?.attachments).toBeUndefined();

    await session.execute({ command: 'run_task', task: 'a' }, { kind: 'user' });

    const place = { baseDir: workspace, sessionId: session.sessionId };
    const spawned = runner.spawn.mock.calls.find((c) => (c[0] as { taskId: string }).taskId === 'a')![0] as { prompt: string };
    expect(spawned.prompt).toContain(`- shot.png (image, 3x2): ${attachmentFile(place, image)}`);
  });

  // Remove attachments rewrites the transcript; a trim (ADR-0055) takes the folder of a session nobody holds and leaves its transcript naming them.
  it.each([
    ['removed', (session: ReturnType<typeof makeSession>) => { session.removeAttachments(); }],
    ['trimmed', (session: ReturnType<typeof makeSession>) => { fs.rmSync(path.join(sessionStore.sessionDataDir(session.sessionId, workspace), 'attachments'), { recursive: true, force: true }); }],
  ])('once %s from the session, is told its runner as gone, never by its path, and is handed to no other task', async (_how, goes) => {
    const sent: Attachment[] = [];
    const answers: { text: string; isError?: boolean }[] = [];
    const planner = scriptedPlanner([
      async (tools) => { answers.push(await tools.submitPlan!({ tasks: [aiTask('a', { attachments: [sent[0].id] }), aiTask('b', { order: 2 })] as never }, signal())); },
      async (tools) => { answers.push(await tools.editPlan!({ ops: [{ op: 'update', taskId: 'b', changes: { attachments: [sent[0].id] } }] } as never, signal())); },
    ]);
    const runner = spyRunner();
    const session = makeSession({ aiService: planner.service, runner, workspaceRoot: () => workspace, modelResolver: { modelsForRunners: vi.fn().mockResolvedValue({}) } });
    const image = storeAttachment({ baseDir: workspace, sessionId: session.sessionId }, { name: 'shot.png', mime: 'image/png', bytes: fs.readFileSync(path.join(FIXTURES, '3x2.png')) });
    sent.push(image);
    await session.startPlanning(GOAL, ['claude-code'], { attachments: [image] });
    const place = { baseDir: workspace, sessionId: session.sessionId };

    goes(session);
    expect(fs.existsSync(attachmentFile(place, image))).toBe(false);
    await session.continueConversation('hand it to b as well');

    expect(answers.map((a) => a.isError ?? false)).toEqual([false, true]);
    expect(taskOf(session, 'b')?.attachments).toBeUndefined();

    await session.execute({ command: 'run_task', task: 'a' }, { kind: 'user' });

    const spawned = runner.spawn.mock.calls.find((c) => (c[0] as { taskId: string }).taskId === 'a')![0] as { prompt: string };
    expect(spawned.prompt).not.toContain(attachmentFile(place, image));
    expect(spawned.prompt).toContain('- shot.png (image, 3x2)');
    expect(spawned.prompt).toContain('removed from the session');
  });

  it('is refused by an id no message was sent with, and on a task that is not the AI\'s', async () => {
    const sent: Attachment[] = [];
    const answers: { text: string; isError?: boolean }[] = [];
    const planner = scriptedPlanner([async (tools) => {
      answers.push(await tools.submitPlan!({ tasks: [aiTask('a', { attachments: ['att-nobody-sent-this'] })] as never }, signal()));
      answers.push(await tools.submitPlan!({ tasks: [aiTask('a', { type: 'user', attachments: [sent[0].id] })] as never }, signal()));
    }]);
    const session = makeSession({ aiService: planner.service, workspaceRoot: () => workspace, modelResolver: { modelsForRunners: vi.fn().mockResolvedValue({}) } });
    const image = storeAttachment({ baseDir: workspace, sessionId: session.sessionId }, { name: 'shot.png', mime: 'image/png', bytes: fs.readFileSync(path.join(FIXTURES, '3x2.png')) });
    sent.push(image);

    await session.startPlanning(GOAL, ['claude-code'], { attachments: [image] });

    expect(answers[0]).toMatchObject({ isError: true, text: expect.stringContaining('att-nobody-sent-this') });
    expect(answers[1]).toMatchObject({ isError: true, text: expect.stringContaining('only an AI task\'s runner reads a file') });
  });

  it('can be handed later by an edit, by its name when only one file carries it', async () => {
    const answers: { text: string; isError?: boolean }[] = [];
    const planner = scriptedPlanner([
      async (tools) => { answers.push(await tools.submitPlan!({ tasks: [aiTask('a')] as never }, signal())); },
      async (tools) => { answers.push(await tools.editPlan!({ ops: [{ op: 'update', taskId: 'a', changes: { attachments: ['shot.png'] } }] } as never, signal())); },
    ]);
    const session = makeSession({ aiService: planner.service, workspaceRoot: () => workspace, modelResolver: { modelsForRunners: vi.fn().mockResolvedValue({}) } });

    await session.startPlanning(GOAL, ['claude-code']);
    const image = session.attach({ name: 'shot.png', mime: 'image/png', bytes: fs.readFileSync(path.join(FIXTURES, '3x2.png')) });
    await session.continueConversation('this is what it looks like', { attachments: [image] });

    expect(answers.map((a) => a.isError ?? false)).toEqual([false, false]);
    expect(taskOf(session, 'a')?.attachments).toEqual([image]);
  });
});
