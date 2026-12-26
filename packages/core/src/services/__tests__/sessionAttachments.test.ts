import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createTask, type ConversationMessage, type LegacyPlanState } from '../../models/Task';
import type { Attachment } from '../../models/Attachment';
import * as sessionStore from '../../utils/sessionStore';
import { attachmentFile, storeAttachment } from '../../utils/attachmentStore';
import type { ContextCondenseRequest, ConversationTurn } from '../AiService';
import { makeSession, type SessionOverrides } from './sessionTestKit';

const GOAL = 'build me a parser';
const FIXTURES = path.join(__dirname, '../../models/__tests__/fixtures/attachments');

const reply = (text: string): ConversationTurn => ({ kind: 'message', text, researchLog: [] });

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

describe('attachments carried with the message they were sent with', () => {
  let workspace: string;

  beforeEach(() => {
    workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-attach-')));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  function stored(sessionId: string, fixture: string, mime: string): Attachment {
    return storeAttachment({ baseDir: workspace, sessionId }, { name: fixture, mime, bytes: fs.readFileSync(path.join(FIXTURES, fixture)) });
  }

  it('keeps a message\'s attachments on its transcript entry, through a save and a load', async () => {
    const session = makeSession({
      saveSession: sessionStore.saveSession,
      aiService: { hasActiveConversation: () => true, continueConversation: vi.fn().mockResolvedValue(reply('Seen.')) },
    });
    sessionStore.saveSession(plannedDialogue(), GOAL, workspace, 'session-original');
    session.loadPlan(sessionStore.loadSession('session-original', workspace)!.plan, GOAL, workspace, { sessionId: 'session-original' });
    const image = stored('session-original', '3x2.png', 'image/png');
    const pdf = stored('session-original', 'one-page.pdf', 'application/pdf');

    await session.continueConversation('this screen breaks', { attachments: [image, pdf] });

    const loaded = sessionStore.loadSession('session-original', workspace)!.plan;
    const sent = loaded.conversationHistory!.find((m) => m.content === 'this screen breaks')!;
    expect(sent.attachments).toEqual([
      { id: image.id, sha256: image.sha256, name: '3x2.png', mime: 'image/png', bytes: 73, width: 3, height: 2, kind: 'image' },
      { id: pdf.id, sha256: pdf.sha256, name: 'one-page.pdf', mime: 'application/pdf', bytes: 3939, kind: 'pdf' },
    ]);
    expect(fs.existsSync(attachmentFile({ baseDir: workspace, sessionId: 'session-original' }, image))).toBe(true);
  });

  it('keeps the attachments of a message queued behind a turn: saved while it waits, shown in the queue, and on its entry once it lands', async () => {
    let finish: (turn: ConversationTurn) => void = () => {};
    const continueConversation = vi.fn()
      .mockImplementationOnce(() => new Promise<ConversationTurn>((resolve) => { finish = resolve; }))
      .mockResolvedValue(reply('Both seen.'));
    const session = makeSession({ saveSession: sessionStore.saveSession, aiService: { hasActiveConversation: () => true, continueConversation } });
    sessionStore.saveSession(plannedDialogue(), GOAL, workspace, 'session-original');
    session.loadPlan(sessionStore.loadSession('session-original', workspace)!.plan, GOAL, workspace, { sessionId: 'session-original' });
    const image = stored('session-original', '3x2.png', 'image/png');

    const first = session.continueConversation('first');
    await vi.waitFor(() => expect(continueConversation).toHaveBeenCalledTimes(1));
    session.queuePrompt('and this one', { sender: { client: 'desktop' }, attachments: [image] });

    const waiting = sessionStore.loadSession('session-original', workspace)!.plan.pendingTurns!;
    expect(waiting.map((t) => [t.text, t.attachments?.map((a) => a.id)])).toEqual([['first', undefined], ['and this one', [image.id]]]);
    expect(session.queuedPrompts()).toEqual([expect.objectContaining({ text: 'and this one', attachments: [image] })]);

    finish(reply('First seen.'));
    await first;
    await vi.waitFor(() => expect(continueConversation).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(session.planState!.conversationHistory!.at(-1)!.content).toBe('Both seen.'));
    const landed = sessionStore.loadSession('session-original', workspace)!.plan.conversationHistory!.find((m) => m.content === 'and this one')!;
    expect(landed.attachments).toEqual([image]);
  });

  it('gives back the files of a message taken out of the queue, and of those a client\'s Stop returns, with their words', async () => {
    let finish: (turn: ConversationTurn) => void = () => {};
    const continueConversation = vi.fn()
      .mockImplementationOnce(() => new Promise<ConversationTurn>((resolve) => { finish = resolve; }))
      .mockResolvedValue(reply('Seen.'));
    const session = makeSession({ saveSession: sessionStore.saveSession, aiService: { hasActiveConversation: () => true, continueConversation } });
    sessionStore.saveSession(plannedDialogue(), GOAL, workspace, 'session-original');
    session.loadPlan(sessionStore.loadSession('session-original', workspace)!.plan, GOAL, workspace, { sessionId: 'session-original' });
    const image = stored('session-original', '3x2.png', 'image/png');
    const pdf = stored('session-original', 'one-page.pdf', 'application/pdf');
    const first = session.continueConversation('first');
    await vi.waitFor(() => expect(continueConversation).toHaveBeenCalledTimes(1));
    const id = session.queuePrompt('look at this', { sender: { client: 'desktop' }, attachments: [image] })!;
    session.queuePrompt('and this', { sender: { client: 'desktop' }, attachments: [pdf] });
    session.queuePrompt('no files', { sender: { client: 'desktop' } });

    expect(session.unqueuePrompt(id)).toEqual({ text: 'look at this', attachments: [image] });
    expect(session.unqueuePrompt(id)).toBeUndefined();
    expect(session.stopPlanner({ client: 'desktop' })).toEqual(expect.objectContaining({ returned: ['and this', 'no files'], returnedAttachments: [pdf] }));

    finish(reply('First seen.'));
    await first.catch(() => undefined);
  });

  it('names the files of a message queued behind a turn on the turn that takes it, for a surface that drew no line for it', async () => {
    let finish: (turn: ConversationTurn) => void = () => {};
    const continueConversation = vi.fn()
      .mockImplementationOnce(() => new Promise<ConversationTurn>((resolve) => { finish = resolve; }))
      .mockResolvedValue(reply('Seen.'));
    const broadcast = vi.fn();
    const session = makeSession({ broadcast, aiService: { hasActiveConversation: () => true, continueConversation } });
    session.loadPlan(plannedDialogue(), GOAL, workspace, { sessionId: 'session-original', persist: false });
    const image = stored('session-original', '3x2.png', 'image/png');
    const pdf = stored('session-original', 'one-page.pdf', 'application/pdf');

    const first = session.continueConversation('first');
    await vi.waitFor(() => expect(continueConversation).toHaveBeenCalledTimes(1));
    session.queuePrompt('look at this', { sender: { client: 'desktop' }, attachments: [image] });
    session.queuePrompt('and this', { sender: { client: 'desktop' }, attachments: [pdf] });
    finish(reply('First seen.'));
    await first;
    await vi.waitFor(() => expect(continueConversation).toHaveBeenCalledTimes(2));

    const starts = broadcast.mock.calls.map(([m]) => m).filter((m) => m.type === 'planner_turn_started');
    expect(starts).toEqual([
      expect.not.objectContaining({ attachments: expect.anything() }),
      expect.objectContaining({ prompt: 'look at this\nand this', attachments: [{ name: '3x2.png', kind: 'image', sha256: image.sha256 }, { name: 'one-page.pdf', kind: 'pdf', sha256: pdf.sha256 }] }),
    ]);
  });

  it('sends what Send now takes from the queue with its attachments, ahead of its own', async () => {
    let finish: (turn: ConversationTurn) => void = () => {};
    const continueConversation = vi.fn()
      .mockImplementationOnce(() => new Promise<ConversationTurn>((resolve) => { finish = resolve; }))
      .mockResolvedValue(reply('All seen.'));
    const session = makeSession({ aiService: { hasActiveConversation: () => true, continueConversation } });
    session.loadPlan(plannedDialogue(), GOAL, workspace, { sessionId: 'session-original', persist: false });
    const image = stored('session-original', '3x2.png', 'image/png');
    const pdf = stored('session-original', 'one-page.pdf', 'application/pdf');

    const first = session.continueConversation('first').catch(() => undefined);
    await vi.waitFor(() => expect(continueConversation).toHaveBeenCalledTimes(1));
    session.queuePrompt('queued', { sender: { client: 'desktop' }, attachments: [image] });
    const now = session.forceSendPrompt('now', { takeQueued: true, attachments: [pdf] });
    finish(reply('cut off'));
    await first;
    await now;

    const sent = session.planState!.conversationHistory!.find((m) => m.content === 'queued\nnow')!;
    expect(sent.attachments).toEqual([image, pdf]);
  });

  it('sends now a message of files alone, with no words', async () => {
    const continueConversation = vi.fn().mockResolvedValue(reply('Seen.'));
    const session = makeSession({ aiService: { hasActiveConversation: () => true, continueConversation } });
    session.loadPlan(plannedDialogue(), GOAL, workspace, { sessionId: 'session-original', persist: false });
    const image = stored('session-original', '3x2.png', 'image/png');

    await session.forceSendPrompt('', { attachments: [image] });

    expect(continueConversation).toHaveBeenCalledTimes(1);
    expect(session.planState!.conversationHistory!.filter((m) => m.attachments)).toEqual([expect.objectContaining({ role: 'user', attachments: [image] })]);
  });

  it('refuses a message of more files than one may carry, however it is sent, and leaves the queue as it was', async () => {
    let finish: (turn: ConversationTurn) => void = () => {};
    const continueConversation = vi.fn()
      .mockImplementationOnce(() => new Promise<ConversationTurn>((resolve) => { finish = resolve; }))
      .mockResolvedValue(reply('Seen.'));
    const session = makeSession({ aiService: { hasActiveConversation: () => true, continueConversation } });
    session.loadPlan(plannedDialogue(), GOAL, workspace, { sessionId: 'session-original', persist: false });
    const image = stored('session-original', '3x2.png', 'image/png');
    const eleven = Array.from({ length: 11 }, () => image);

    await expect(session.continueConversation('look', { attachments: eleven })).rejects.toThrow(/at most 10/);
    const first = session.continueConversation('first').catch(() => undefined);
    await vi.waitFor(() => expect(continueConversation).toHaveBeenCalledTimes(1));
    expect(() => session.queuePrompt('look', { sender: { client: 'desktop' }, attachments: eleven })).toThrow(/at most 10/);
    session.queuePrompt('queued', { sender: { client: 'desktop' } });
    await expect(session.forceSendPrompt('look', { takeQueued: true, attachments: eleven })).rejects.toThrow(/at most 10/);

    expect(session.queuedPrompts().map((q) => q.text)).toEqual(['queued']);
    finish(reply('First seen.'));
    await first;
  });

  it('sends messages queued behind a turn as one turn only as far as the cap on a message\'s files, and the rest in the next', async () => {
    let finish: (turn: ConversationTurn) => void = () => {};
    const continueConversation = vi.fn()
      .mockImplementationOnce(() => new Promise<ConversationTurn>((resolve) => { finish = resolve; }))
      .mockResolvedValue(reply('Seen.'));
    const session = makeSession({ aiService: { hasActiveConversation: () => true, continueConversation } });
    session.loadPlan(plannedDialogue(), GOAL, workspace, { sessionId: 'session-original', persist: false });
    const image = stored('session-original', '3x2.png', 'image/png');
    const six = Array.from({ length: 6 }, () => image);

    const first = session.continueConversation('first');
    await vi.waitFor(() => expect(continueConversation).toHaveBeenCalledTimes(1));
    session.queuePrompt('these', { sender: { client: 'desktop' }, attachments: six });
    session.queuePrompt('and these', { sender: { client: 'desktop' }, attachments: six });
    finish(reply('First seen.'));
    await first;

    await vi.waitFor(() => expect(continueConversation).toHaveBeenCalledTimes(3));
    await vi.waitFor(() => expect(session.queuedPrompts()).toEqual([]));
    const sent = session.planState!.conversationHistory!.filter((m) => m.attachments);
    expect(sent.map((m) => [m.content, m.attachments!.length])).toEqual([['these', 6], ['and these', 6]]);
  });

  it('takes from the queue on Send now only as much as its own files leave room for; the rest stays queued', async () => {
    let finish: (turn: ConversationTurn) => void = () => {};
    const continueConversation = vi.fn()
      .mockImplementationOnce(() => new Promise<ConversationTurn>((resolve) => { finish = resolve; }))
      .mockResolvedValue(reply('Seen.'));
    const session = makeSession({ aiService: { hasActiveConversation: () => true, continueConversation } });
    session.loadPlan(plannedDialogue(), GOAL, workspace, { sessionId: 'session-original', persist: false });
    const image = stored('session-original', '3x2.png', 'image/png');
    const six = Array.from({ length: 6 }, () => image);

    const first = session.continueConversation('first').catch(() => undefined);
    await vi.waitFor(() => expect(continueConversation).toHaveBeenCalledTimes(1));
    session.queuePrompt('queued', { sender: { client: 'desktop' }, attachments: six });
    const now = session.forceSendPrompt('now', { takeQueued: true, attachments: six });
    finish(reply('cut off'));
    await first;
    await now;

    await vi.waitFor(() => expect(session.planState!.conversationHistory!.filter((m) => m.attachments).length).toBe(2));
    const sent = session.planState!.conversationHistory!.filter((m) => m.attachments);
    expect(sent.map((m) => [m.content, m.attachments!.length])).toEqual([['now', 6], ['queued', 6]]);
  });

  /** A saved session whose second message was sent with an image, and its fourth with a PDF. */
  function attachedSession() {
    const image = stored('session-original', '3x2.png', 'image/png');
    const pdf = stored('session-original', 'one-page.pdf', 'application/pdf');
    const plan = plannedDialogue();
    plan.conversationHistory!.push(
      { role: 'user', content: 'this screen breaks', timestamp: '2026-01-01T00:00:02Z', attachments: [image] },
      { role: 'assistant', content: 'Fixed in task 1.', timestamp: '2026-01-01T00:00:03Z' },
      { role: 'user', content: 'and per this spec', timestamp: '2026-01-01T00:00:04Z', attachments: [pdf] },
      { role: 'assistant', content: 'Noted.', timestamp: '2026-01-01T00:00:05Z' },
    );
    const session = makeSession({ saveSession: sessionStore.saveSession });
    sessionStore.saveSession(plan, GOAL, workspace, 'session-original');
    session.loadPlan(sessionStore.loadSession('session-original', workspace)!.plan, GOAL, workspace, { sessionId: 'session-original' });
    return { session, image, pdf };
  }

  it('gives a fork its own copy of every file its transcript names', () => {
    const { session, image, pdf } = attachedSession();

    const fork = session.forkConversation();

    const forked = sessionStore.loadSession(fork.sessionId, workspace)!.plan;
    expect(forked.conversationHistory!.flatMap((m) => m.attachments ?? [])).toEqual([image, pdf]);
    for (const attachment of [image, pdf]) {
      const copy = attachmentFile({ baseDir: workspace, sessionId: fork.sessionId }, attachment);
      expect(fs.readFileSync(copy)).toEqual(fs.readFileSync(attachmentFile({ baseDir: workspace, sessionId: 'session-original' }, attachment)));
    }
    // The fork outlives the original: deleting it leaves the fork's files.
    sessionStore.deleteSession('session-original', workspace);
    expect(fs.existsSync(attachmentFile({ baseDir: workspace, sessionId: fork.sessionId }, image))).toBe(true);
  });

  it('gives back the rewound message\'s attachments with its text, and the fork the files to send them again', () => {
    const { session, image, pdf } = attachedSession();

    const rewind = session.rewindConversation(4);

    expect(rewind.rewoundMessage).toBe('and per this spec');
    expect(rewind.rewoundAttachments).toEqual([pdf]);
    const forked = sessionStore.loadSession(rewind.sessionId, workspace)!.plan;
    expect(forked.conversationHistory!.map((m) => m.attachments?.map((a) => a.name))).toEqual([undefined, undefined, ['3x2.png'], undefined]);
    for (const attachment of [image, pdf]) {
      expect(fs.existsSync(attachmentFile({ baseDir: workspace, sessionId: rewind.sessionId }, attachment))).toBe(true);
    }
  });

  it('gives a rewind\'s fork the files its tasks hold, sent after the message it rewound to', () => {
    const image = stored('session-original', '3x2.png', 'image/png');
    const plan = plannedDialogue();
    plan.tasks = [createTask({ id: 't1', order: 1, title: 'Parse JSON', prompt: 'do it', assignedRunner: 'claude-code', attachments: [image] })];
    plan.conversationHistory!.push(
      { role: 'user', content: 'first follow-up, no files', timestamp: '2026-01-01T00:00:02Z' },
      { role: 'assistant', content: 'Noted.', timestamp: '2026-01-01T00:00:03Z' },
      { role: 'user', content: 'here is the screen', timestamp: '2026-01-01T00:00:04Z', attachments: [image] },
      { role: 'assistant', content: 'Handed to task 1.', timestamp: '2026-01-01T00:00:05Z' },
    );
    const session = makeSession({ saveSession: sessionStore.saveSession });
    sessionStore.saveSession(plan, GOAL, workspace, 'session-original');
    session.loadPlan(sessionStore.loadSession('session-original', workspace)!.plan, GOAL, workspace, { sessionId: 'session-original' });

    const rewind = session.rewindConversation(2);

    const forked = sessionStore.loadSession(rewind.sessionId, workspace)!.plan;
    expect(forked.conversationHistory!.flatMap((m) => m.attachments ?? [])).toEqual([]);
    expect(forked.tasks[0].attachments).toEqual([image]);
    expect(fs.readFileSync(attachmentFile({ baseDir: workspace, sessionId: rewind.sessionId }, image)))
      .toEqual(fs.readFileSync(attachmentFile({ baseDir: workspace, sessionId: 'session-original' }, image)));
  });

  it('gives back no attachments for a rewound message sent with none', () => {
    const { session } = attachedSession();
    session.planState!.conversationHistory!.push({ role: 'user', content: 'plain', timestamp: '2026-01-01T00:00:06Z' });

    expect(session.rewindConversation(6)).not.toHaveProperty('rewoundAttachments');
  });

  it('condenses an image to its name and size: the summary is written from text, never pixels', async () => {
    const replays: ConversationMessage[][] = [];
    const condenseContext = vi.fn(async (request: ContextCondenseRequest) => {
      replays.push(request.replay ?? []);
      return 'The screen breaks; a spec was given.';
    });
    const session = makeSession({ aiService: { hasActiveConversation: () => false, condenseContext, reset: () => undefined } });
    const plan = plannedDialogue();
    const image = stored('session-original', '3x2.png', 'image/png');
    const pdf = stored('session-original', 'one-page.pdf', 'application/pdf');
    plan.conversationHistory!.push(
      { role: 'user', content: 'this screen breaks', timestamp: '2026-01-01T00:00:02Z', attachments: [image, pdf] },
      { role: 'assistant', content: 'Fixed in task 1.', timestamp: '2026-01-01T00:00:03Z' },
      { role: 'user', content: 'and this one', timestamp: '2026-01-01T00:00:04Z' },
      { role: 'assistant', content: 'Noted.', timestamp: '2026-01-01T00:00:05Z' },
      { role: 'user', content: 'go on', timestamp: '2026-01-01T00:00:06Z' },
      { role: 'assistant', content: 'Going.', timestamp: '2026-01-01T00:00:07Z' },
    );
    session.loadPlan(plan, GOAL, workspace, { sessionId: 'session-original', persist: false });

    await session.compactConversation();

    const told = replays[0].find((m) => m.content.startsWith('this screen breaks'))!;
    expect(told.content).toBe('this screen breaks\n[image: 3x2.png, 3x2]');
    expect(told.attachments).toEqual([pdf]);
    // The transcript keeps every message as it was sent.
    expect(session.planState!.conversationHistory![2].attachments).toEqual([image, pdf]);
  });

  /** Three messages to a live planner, the first sent with an image and a PDF. */
  async function liveWithImage(aiService: SessionOverrides['aiService']) {
    const session = makeSession({ aiService });
    session.loadPlan(plannedDialogue(), GOAL, workspace, { sessionId: 'session-original', persist: false });
    const image = stored('session-original', '3x2.png', 'image/png');
    const pdf = stored('session-original', 'one-page.pdf', 'application/pdf');
    await session.continueConversation('this screen breaks', { attachments: [image, pdf] });
    await session.continueConversation('two');
    await session.continueConversation('three');
    return { session, image, pdf };
  }

  it('tells the summary of a live context, which holds only a message\'s words, of each image it was sent with', async () => {
    const requests: ContextCondenseRequest[] = [];
    const condenseContext = vi.fn(async (request: ContextCondenseRequest) => {
      requests.push(request);
      return 'The screen breaks.';
    });
    const { session, image, pdf } = await liveWithImage({
      hasActiveConversation: () => true, continueConversation: vi.fn().mockResolvedValue(reply('Seen.')), condenseContext, reset: () => undefined,
    });

    await session.compactConversation();

    expect(requests[0].replay).toBeUndefined();
    // Each with its id, by which a task is handed it: the summary is all the next context has of them.
    expect(requests[0].images).toEqual([`[image: 3x2.png, 3x2] id=${image.id}, sent with "this screen breaks"`, `[PDF: ${pdf.name}] id=${pdf.id}, sent with "this screen breaks"`]);
    expect(session.planState!.conversationHistory!.find((m) => m.content === 'this screen breaks')!.attachments).toEqual([image, pdf]);
  });

  it('tells a harness planner\'s summary turn on its live session of each image a message was sent with', async () => {
    const continueConversation = vi.fn(async (_request: string) => reply('Seen.'));
    const { session } = await liveWithImage({ hasActiveConversation: () => true, continueConversation, reset: () => undefined });
    continueConversation.mockResolvedValueOnce(reply('<conversation_summary>The screen breaks.</conversation_summary>'));

    await session.compactConversation();

    expect(continueConversation.mock.calls.at(-1)![0]).toMatch(/\[image: 3x2\.png, 3x2\] id=\S+, sent with "this screen breaks"/);
  });

  it('tells no images to a summary of a context sent none', async () => {
    const condenseContext = vi.fn(async (_request: ContextCondenseRequest) => 'Nothing to see.');
    const session = makeSession({
      aiService: { hasActiveConversation: () => true, continueConversation: vi.fn().mockResolvedValue(reply('Seen.')), condenseContext, reset: () => undefined },
    });
    session.loadPlan(plannedDialogue(), GOAL, workspace, { sessionId: 'session-original', persist: false });
    for (const text of ['one', 'two', 'three']) await session.continueConversation(text);

    await session.compactConversation();

    expect(condenseContext.mock.calls[0][0]).not.toHaveProperty('images');
  });
});

describe('a goal sent with attachments', () => {
  let workspace: string;

  beforeEach(() => {
    workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-attach-goal-')));
  });

  afterEach(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  it('keeps them on the first message, in the session the goal opens, uploaded before it was minted', async () => {
    const saved: ConversationMessage[] = [];
    const session = makeSession({
      aiService: { hasActiveConversation: () => false, reset() {}, restart() {}, startConversation: async () => reply('Seen.') },
      workspaceRoot: () => workspace,
      saveSession: (plan) => { saved.splice(0, saved.length, ...(plan.conversationHistory ?? [])); return undefined as never; },
    });
    const before = session.sessionId;
    const image = storeAttachment({ baseDir: workspace, sessionId: before }, { name: 'shot.png', mime: 'image/png', bytes: fs.readFileSync(path.join(FIXTURES, '3x2.png')) });

    await session.startPlanning(GOAL, ['claude-code'], { attachments: [image] });

    expect(saved[0]).toMatchObject({ content: GOAL, attachments: [image] });
    expect(fs.existsSync(attachmentFile({ baseDir: workspace, sessionId: session.sessionId }, image))).toBe(true);
  });
});

describe('Remove attachments', () => {
  let workspace: string;

  beforeEach(() => {
    workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-attach-remove-')));
  });

  afterEach(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  it('deletes the session\'s files and leaves each one\'s name in the message it was sent with, saved', () => {
    const where = { baseDir: workspace, sessionId: 'session-original' };
    const image = storeAttachment(where, { name: 'shot.png', mime: 'image/png', bytes: fs.readFileSync(path.join(FIXTURES, '3x2.png')) });
    const pdf = storeAttachment(where, { name: 'spec.pdf', mime: 'application/pdf', bytes: fs.readFileSync(path.join(FIXTURES, 'one-page.pdf')) });
    const plan = plannedDialogue();
    plan.conversationHistory!.push(
      { role: 'user', content: 'this screen breaks', timestamp: '2026-01-01T00:00:02Z', attachments: [image, pdf] },
      { role: 'assistant', content: 'Fixed in task 1.', timestamp: '2026-01-01T00:00:03Z' },
      { role: 'user', content: '', timestamp: '2026-01-01T00:00:04Z', attachments: [image] },
    );
    const session = makeSession({ saveSession: sessionStore.saveSession });
    sessionStore.saveSession(plan, GOAL, workspace, 'session-original');
    session.loadPlan(sessionStore.loadSession('session-original', workspace)!.plan, GOAL, workspace, { sessionId: 'session-original' });

    session.removeAttachments();

    expect(fs.existsSync(path.dirname(attachmentFile(where, image)))).toBe(false);
    const saved = sessionStore.loadSession('session-original', workspace)!.plan.conversationHistory!;
    expect(saved.slice(2).map(({ content, attachments }) => ({ content, attachments }))).toEqual([
      { content: 'this screen breaks\n[image removed: shot.png]\n[PDF removed: spec.pdf]', attachments: undefined },
      { content: 'Fixed in task 1.', attachments: undefined },
      { content: '[image removed: shot.png]', attachments: undefined },
    ]);
  });
});

describe('a file attached in a surface that holds the session itself', () => {
  let workspace: string;

  beforeEach(() => {
    workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-attach-own-')));
  });

  afterEach(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  it('is kept in the session\'s own attachments, and a message names it there', () => {
    const session = makeSession({ workspaceRoot: () => workspace });
    session.loadPlan(plannedDialogue(), GOAL, workspace, { sessionId: 'session-own', persist: false });

    const kept = session.attach({ name: 'shot.png', mime: 'image/png', bytes: fs.readFileSync(path.join(FIXTURES, '3x2.png')) });

    expect(fs.existsSync(attachmentFile({ baseDir: workspace, sessionId: 'session-own' }, kept))).toBe(true);
    expect(session.attachedFiles([kept])).toEqual([kept]);
    expect(() => session.attachedFiles([{ ...kept, sha256: 'f'.repeat(64) }])).toThrow(/not in this session/);
  });

  // A running task's message is words alone at every runner's seam, and each runner reads a file by its path.
  it('is named with its path under a message to a running task', () => {
    const session = makeSession({ workspaceRoot: () => workspace });
    session.loadPlan(plannedDialogue(), GOAL, workspace, { sessionId: 'session-own', persist: false });
    const kept = session.attach({ name: 'shot.png', mime: 'image/png', bytes: fs.readFileSync(path.join(FIXTURES, '3x2.png')) });
    const file = path.join(workspace, '.ordewell', 'sessions', 'session-own', 'attachments', `${kept.sha256}.png`);

    expect(session.withFiles('like this', [kept])).toBe(`like this\n\nAttached files, on disk for you to read:\n- shot.png (image, 3x2): ${file}`);
    expect(session.withFiles('', [kept])).toBe(`Attached files, on disk for you to read:\n- shot.png (image, 3x2): ${file}`);
    expect(() => session.withFiles('x', [{ ...kept, sha256: 'f'.repeat(64) }])).toThrow(/not in this session/);
  });
});
