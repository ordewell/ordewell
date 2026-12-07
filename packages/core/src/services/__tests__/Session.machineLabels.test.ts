import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createTask, type ConversationMessage, type LegacyPlanState } from '../../models/Task';
import type { MachineLabel } from '../../models/Machine';
import type { IApproval } from '../../interfaces/IApproval';
import * as sessionStore from '../../utils/sessionStore';
import { fromTranscript } from '../../conversation/transcript';
import { EMPTY_CONVERSATION, reduceConversation } from '../../conversation/reduce';
import { removeDir } from '../../testing';
import type { ConversationTurn } from '../AiService';
import type { SessionMessage } from '../SessionMessage';
import { closeSessions, fakeFs, makeSession, type SessionOverrides } from './sessionTestKit';

/*
 * Which machine did what (ADR-0084 M9): kept in the session file, announced,
 * and drawn for a machine that is not the one doing the work.
 */
const laptop: MachineLabel = { machine: 'laptop', elsewhere: true };
const studio: MachineLabel = { machine: 'studio' };

const reply = (text: string): ConversationTurn => ({ kind: 'message', text, researchLog: [] });

/** A planner whose turns answer at once, or wait for `release` once `hold` is called. */
function planner() {
  let held: Promise<void> | null = null;
  let release = () => {};
  const answer = async () => { await held; return reply('Noted.'); };
  return {
    hold: () => { held = new Promise<void>((resolve) => { release = () => { held = null; resolve(); }; }); },
    release: () => release(),
    service: { hasActiveConversation: () => false, reset() {}, restart() {}, startConversation: answer, continueConversation: answer },
  };
}

let workspace = '';
afterEach(async () => {
  await closeSessions();
  if (workspace) await removeDir(workspace);
});

function open(saved: Partial<LegacyPlanState> = {}, overrides: SessionOverrides = {}) {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-labels-'));
  fs.mkdirSync(path.join(workspace, '.git'));
  const messages: SessionMessage[] = [];
  const ai = planner();
  const session = makeSession({
    aiService: ai.service,
    saveSession: sessionStore.saveSession,
    workspaceRoot: () => workspace,
    broadcast: (message) => messages.push(message),
    ...overrides,
  });
  const at = '2026-12-07T10:00:00.000Z';
  const plan: LegacyPlanState = {
    tasks: [createTask({ id: 't1', order: 1, title: 'Parse JSON', prompt: 'do it', assignedRunner: 'claude-code', taskMode: 'acceptEdits' })],
    generatedAt: at, lastUpdated: at, status: 'approved', runners: ['claude-code'], conversationHistory: [], ...saved,
  };
  session.loadPlan(plan, 'the goal', workspace, { sessionId: 'session-labels' });
  const file = () => sessionStore.loadSession('session-labels', workspace)!.plan;
  const said = () => (file().conversationHistory ?? []).map((m): [string, MachineLabel | undefined] => [m.content, m.from]);
  const drawn = () => {
    const { conversationHistory, researchLog } = file();
    return fromTranscript(conversationHistory, researchLog).blocks.flatMap((b) => (b.type === 'message' && b.role !== 'planner' ? [[b.text, b.from]] : []));
  };
  return { session, messages, ai, file, said, drawn };
}

const of = <T extends SessionMessage['type']>(messages: SessionMessage[], type: T) =>
  messages.filter((m): m is Extract<SessionMessage, { type: T }> => m.type === type);

describe('a planner message', () => {
  it('is saved and announced with its machine, and drawn with one that is not doing the work', async () => {
    const { session, messages, said, drawn } = open();

    await session.continueConversation('use sqlite', { from: laptop });
    await session.continueConversation('and test it', { from: studio });

    expect(said().filter(([, from]) => from)).toEqual([['use sqlite', laptop], ['and test it', studio]]);
    expect(of(messages, 'planner_turn_started').map((m) => m.from)).toEqual([laptop, studio]);
    expect(drawn()).toEqual([['use sqlite', 'laptop'], ['and test it', undefined]]);
    const live = of(messages, 'planner_turn_started').reduce((view, m) => reduceConversation(view, m), EMPTY_CONVERSATION);
    expect(live.blocks.flatMap((b) => (b.type === 'message' ? [b.from] : []))).toEqual(['laptop', undefined]);
  });

  it('names every machine whose queued messages go as one', async () => {
    const { session, ai, said } = open();
    ai.hold();
    const first = session.continueConversation('plan it', { from: studio });
    await vi.waitFor(() => expect(session.plannerTurnId).toBeDefined());

    session.queuePrompt('use sqlite', { sender: { client: 'a' }, from: laptop });
    session.queuePrompt('and test it', { sender: { client: 'b' }, from: studio });
    ai.release();
    await first;

    await vi.waitFor(() => expect(said()).toContainEqual(['use sqlite\nand test it', { machine: 'laptop, studio', elsewhere: true }]));
  });

  it('names the machine whose queued message another sends now', async () => {
    const { session, ai, said } = open();
    ai.hold();
    const first = session.continueConversation('plan it', { from: studio }).catch(() => undefined);
    await vi.waitFor(() => expect(session.plannerTurnId).toBeDefined());
    session.queuePrompt('use sqlite', { sender: { client: 'a' }, from: laptop });

    const forced = session.forceSendPrompt('now', { sender: { client: 'b' }, from: studio, takeQueued: true });
    ai.release();
    await Promise.all([first, forced]);

    expect(said()).toContainEqual(['use sqlite\nnow', { machine: 'laptop, studio', elsewhere: true }]);
  });

  it('keeps the machine of the goal that opened the session', async () => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-labels-'));
    const saved: ConversationMessage[] = [];
    const session = makeSession({
      aiService: planner().service,
      workspaceRoot: () => workspace,
      saveSession: (plan) => { saved.splice(0, saved.length, ...(plan.conversationHistory ?? [])); return undefined as never; },
    });

    await session.startPlanning('build a parser', ['claude-code'], { from: laptop });

    expect(saved[0]).toMatchObject({ content: 'build a parser', from: laptop });
  });
});

describe('a command run by the user', () => {
  it('keeps its machine in the record, and says it in the line of one elsewhere', async () => {
    const { session, file } = open();

    await session.execute({ command: 'skip_task', task: 't1' }, { kind: 'user', from: laptop });

    const entry = file().conversationHistory!.find((m) => m.kind === 'execution')!;
    expect(entry.execution?.from).toEqual(laptop);
    expect(entry.content).toBe('You skipped task #1 "Parse JSON". (from laptop)');
  });

  it('adds nothing to the line of one on the machine doing the work', async () => {
    const { session, file } = open();

    await session.execute({ command: 'skip_task', task: 't1' }, { kind: 'user', from: studio });

    const entry = file().conversationHistory!.find((m) => m.kind === 'execution')!;
    expect(entry.execution?.from).toEqual(studio);
    expect(entry.content).toBe('You skipped task #1 "Parse JSON".');
  });
});

describe('a plan edit', () => {
  it('is kept and announced with the machine it came from', async () => {
    const { session, messages, file, drawn } = open();

    await session.updateTask('t1', { title: 'Parse JSON5' }, { from: laptop });
    await session.addTask({ title: 'Write docs' }, { from: laptop });
    await session.removeTask('t1', { from: studio });

    const lines = [
      ['Task #1 "Parse JSON5" edited from laptop.', laptop],
      ['Task "Write docs" added from laptop.', laptop],
      ['Task #1 "Parse JSON5" removed from studio.', studio],
    ];
    expect(file().conversationHistory!.map((m) => [m.content, m.from])).toEqual(lines);
    expect(of(messages, 'machine_action').map((m) => [m.text, m.from])).toEqual(lines);
    expect(drawn().map(([text]) => text)).toEqual(lines.map(([text]) => text));
  });

  it('writes nothing when no machine is named, or nothing changed', async () => {
    const { session, file } = open();

    await session.updateTask('t1', { title: 'Renamed' });
    await session.updateTask('t1', {}, { from: laptop });
    await session.updateTask('nope', { title: 'x' }, { from: laptop });

    expect(file().conversationHistory).toEqual([]);
  });
});

describe('an answer to the planner', () => {
  it('is kept with the machine it came from', async () => {
    let policy: IApproval | undefined;
    const { session, file } = open({}, { fsAdapter: { ...fakeFs(), setApproval: (approval) => { policy = approval; } } });
    const asked = policy!.request({ kind: 'shell_command', subject: 'npm test', scope: 'npm test' });
    await vi.waitFor(() => expect(session.outstandingApprovals()).toHaveLength(1));

    session.resolveApproval(session.outstandingApprovals()[0].id, false, laptop);

    expect(await asked).toBe(false);
    expect(file().conversationHistory!.map((m) => [m.content, m.from])).toEqual([['Denied from laptop: npm test', laptop]]);
  });
});

describe('a session file from before labels', () => {
  it('loads, draws its messages without one, and takes labelled ones after them', async () => {
    const at = '2026-01-01T00:00:00Z';
    const { session, said, drawn } = open({
      conversationHistory: [
        { role: 'user', content: 'the old goal', timestamp: at },
        { role: 'assistant', content: 'You skipped task #1.', timestamp: at, kind: 'execution', execution: { command: 'skip_task', actor: 'user', outcome: 'done', at } },
      ],
      pendingTurns: [],
    });

    expect(drawn()).toEqual([['the old goal', undefined], ['You skipped task #1.', undefined]]);
    await session.continueConversation('and now', { from: laptop });

    expect(said().filter(([, from]) => from)).toEqual([['and now', laptop]]);
  });
});
