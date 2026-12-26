import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fromTranscript, joinConversation, readPlanPart, saveSession, type AdoptSessionResponse, type LegacyPlanState, type PlannerTurnFrame, type SessionChatPart, type SessionPlanPart,
} from '@ordewell/core';
import { removeDir } from '@ordewell/core/testing';
import { createApp } from '../../app';
import { OrchestratorPool } from '../../pool/orchestratorPool';
import { METERED_HEADER } from '../../ws/metered';
import { largeSession } from './largeSession';

const KB = 1024;
const roots: string[] = [];
const pools: OrchestratorPool[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const pool of pools.splice(0)) pool.destroyAll();
  for (const root of roots.splice(0)) await removeDir(root);
});

/** A daemon that holds `plan`, asked for a part of it as a phone's link asks. */
function daemonWith(plan: LegacyPlanState) {
  const root = mkdtempSync(join(tmpdir(), 'ordewell-parts-'));
  mkdirSync(join(root, '.git'));
  roots.push(root);
  saveSession(plan, 'Goal', root, 's1');
  const pool = new OrchestratorPool({ accountLimitCollectors: () => [] });
  pools.push(pool);
  const app = createApp(pool, { port: 1, token: 'token', tokenFile: 'token' });
  const load = async <T>(query: Record<string, string> = {}, id = 's1') => {
    const response = await app.request(`http://127.0.0.1:1/api/sessions/${id}/load?${new URLSearchParams({ workspace: root, ...query })}`, {
      method: 'POST', headers: { host: '127.0.0.1:1', authorization: 'Bearer token', [METERED_HEADER]: '1' },
    });
    const text = await response.text();
    expect(response.status, text.slice(0, 200)).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    return { bytes: text.length, answer: JSON.parse(text) as T };
  };
  /** A change as a client makes it, through the daemon's own route. */
  const edit = async (method: 'POST' | 'PUT', path: string, body: unknown) => {
    const response = await app.request(`http://127.0.0.1:1/api/plans/s1/tasks${path}?${new URLSearchParams({ workspace: root })}`, {
      method, body: JSON.stringify(body), headers: { host: '127.0.0.1:1', authorization: 'Bearer token', 'content-type': 'application/json' },
    });
    expect(response.status, await response.clone().text()).toBe(200);
  };
  const chat = async (query: Record<string, string> = {}) => load<SessionChatPart>({ part: 'chat', ...query });
  const planPart = async (query: Record<string, string> = {}) => load<SessionPlanPart>({ part: 'plan', ...query });
  /** The session as it is held: what a change to it is made on. */
  const live = () => pool.getPlan('s1')!;
  return { pool, root, load, edit, chat, plan: planPart, live };
}

const at = (minute: number): string => new Date(Date.UTC(2026, 0, 1) + minute * 60_000).toISOString();
const messages = ({ conversation }: SessionChatPart): number[] => (conversation!.conversationHistory ?? []).flatMap(({ content }) => /^Message (\d+)\./.exec(content)?.[1] ?? []).map(Number);
const since = ({ position }: SessionChatPart): string => `${position.stream}.${position.seq}`;

describe('the chat of a session, asked for before its plan', () => {
  it('is small whatever the session\'s size, and has the newest messages, each once', async () => {
    const { chat } = daemonWith(largeSession({ tasks: 500 }));
    const { bytes, answer } = await chat();

    expect(bytes).toBeLessThan(64 * KB);
    expect(answer).toMatchObject({ ok: true, part: 'chat', goal: 'Goal', progress: { done: 495, total: 500 }, run: { escalations: [] }, approvals: [] });
    const numbers = messages(answer);
    expect(numbers.length).toBeGreaterThan(10);
    expect(numbers).toEqual(numbers.map((_, i) => 1700 - numbers.length + i));
    // Back to one moment, messages and steps alike: nothing of that moment is left behind.
    const { conversationHistory, researchLog } = answer.conversation!;
    const began = [...conversationHistory!, ...researchLog!].map(({ timestamp }) => timestamp).sort()[0];
    expect(answer.earlier).toBe(began);
    expect(JSON.stringify(answer)).not.toContain('What task');
  });

  it('goes back past what is small to the person\'s own newest message, when that is near', async () => {
    const plan = largeSession({ tasks: 3, messages: 40, steps: 10 });
    plan.conversationHistory!.push({ role: 'user', content: 'My question', timestamp: at(100) });
    plan.researchLog = [...plan.researchLog!, ...Array.from({ length: 80 }, (_, i) => ({ ...plan.researchLog![0]!, id: `late-${i}`, timestamp: at(101 + i) }))] as never;
    plan.conversationHistory!.push({ role: 'assistant', content: 'My answer', timestamp: at(200) });
    const { answer } = await daemonWith(plan).chat();
    expect(answer.conversation!.conversationHistory!.map(({ content }) => content)).toEqual(['My question', 'My answer']);
    expect(answer.earlier).toBe(at(100));
  });

  it('is whole for a short session, with no moment left to read back from', async () => {
    const plan = largeSession({ tasks: 3, messages: 6, steps: 4 });
    const { answer } = await daemonWith(plan).chat();
    expect(messages(answer)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(answer.earlier).toBeUndefined();
    expect(answer.conversation!.researchLog).toHaveLength(4);
  });

  it('keeps the summary a condensed transcript starts with, however long what follows it is', async () => {
    const plan = largeSession({ tasks: 3, messages: 400, steps: 0 });
    plan.conversationHistory![0] = { role: 'assistant', kind: 'compaction', content: 'What was said before, in short.', timestamp: at(0) } as never;
    const { answer } = await daemonWith(plan).chat();
    const history = answer.conversation!.conversationHistory!;
    expect(history[0]!.content).toBe('What was said before, in short.');
    expect(messages(answer).at(-1)).toBe(399);
    expect(messages(answer)[0]).toBeGreaterThan(300);
    // Everything but the summary begins no earlier than the moment told.
    expect(history[1]!.timestamp).toBe(answer.earlier);
    expect(fromTranscript(history, []).blocks[0]).toMatchObject({ type: 'compaction' });
  });

  it('keeps a compaction where it was made in the conversation', async () => {
    const plan = largeSession({ tasks: 3, messages: 30, steps: 0 });
    plan.conversationHistory!.splice(20, 0, { role: 'assistant', kind: 'compaction', content: 'In short.', timestamp: plan.conversationHistory![19]!.timestamp } as never);
    const { answer } = await daemonWith(plan).chat();
    const kinds = answer.conversation!.conversationHistory!.map(({ kind }) => kind);
    expect(kinds.filter((kind) => kind === 'compaction')).toHaveLength(1);
  });

  it('says of an unchanged session only that, and tells the rest once something was said', async () => {
    const { chat, pool, live } = daemonWith(largeSession({ tasks: 50 }));
    const first = (await chat()).answer;
    const again = await chat({ since: since(first) });
    expect(again.answer).toEqual({ ok: true, part: 'chat', goal: 'Goal', position: first.position, unchanged: true });
    expect(again.bytes).toBeLessThan(250);

    live().conversationHistory!.push({ role: 'user', content: 'Message 1700. New.', timestamp: at(60_000) });
    pool.sessionsChanged(roots[0]!, 'opened');
    (pool as unknown as { broadcast(id: string, ws: undefined, msg: unknown): void }).broadcast('s1', undefined, { type: 'notice', level: 'info', message: 'x' });
    const then = (await chat({ since: since(first) })).answer;
    expect(then.unchanged).toBeUndefined();
    expect(messages(then).at(-1)).toBe(1700);
  });

  it('is only what came since for a client that holds the rest, and joins it with nothing lost or doubled', async () => {
    const { chat, live } = daemonWith(largeSession({ tasks: 5, messages: 60, steps: 20 }));
    const first = (await chat()).answer;
    const history = first.conversation!.conversationHistory!;
    const after = history.at(-10)!.timestamp;
    for (let i = 60; i < 75; i++) live().conversationHistory!.push({ role: i % 2 ? 'assistant' : 'user', content: `Message ${i}.`, timestamp: at(1000 + i) });
    const next = await chat({ since: 'another.1', after });

    expect(next.answer.joins).toBe(after);
    expect(next.answer.earlier).toBeUndefined();
    expect(messages(next.answer).length).toBeLessThan(30);
    const joined = joinConversation(first.conversation!, next.answer.conversation!, next.answer.joins!);
    expect(messages({ conversation: joined } as SessionChatPart)).toEqual([...messages(first), ...Array.from({ length: 15 }, (_, i) => 60 + i)]);
  });

  it('stands alone when more came since than a phone is sent', async () => {
    const { chat } = daemonWith(largeSession({ tasks: 5 }));
    const { bytes, answer } = await chat({ after: at(10) });
    expect(answer.joins).toBeUndefined();
    expect(answer.earlier).toBeDefined();
    expect(bytes).toBeLessThan(64 * KB);
  });
});

describe('the chat of a session whose planner is in a turn', () => {
  const STEP = { id: 'x', tool: 'read_file', args: 'a', success: true, outcome: 'success', timestamp: at(5000) };
  const turn = (frames: PlannerTurnFrame[], transcriptFrom: number) => ({ turnId: 'turn-1', transcriptFrom, frames: [{ type: 'planner_turn_started', turnId: 'turn-1', prompt: 'Go on' } as PlannerTurnFrame, ...frames] });

  it('has what the turn has shown, and of the transcript only what stood before it', async () => {
    const { pool, chat, live } = daemonWith(largeSession({ tasks: 5, messages: 60, steps: 0 }));
    await chat();
    live().conversationHistory!.push({ role: 'assistant', kind: 'system', content: 'Written in mid-turn', timestamp: at(5001) } as never);
    vi.spyOn(pool, 'plannerTurn').mockReturnValue(turn([{ type: 'planner_text_delta', turnId: 'turn-1', segmentId: 's', text: 'So far' }], 60));
    const { answer } = await chat();
    expect(answer.plannerTurn!.frames.map(({ type }) => type)).toEqual(['planner_turn_started', 'planner_text_delta']);
    // The client draws what it is sent, so the cut is made here.
    expect(answer.plannerTurn!.transcriptFrom).toBeUndefined();
    expect(JSON.stringify(answer.conversation)).not.toContain('mid-turn');
    expect(messages(answer).at(-1)).toBe(59);
  });

  it('cuts a turn of hundreds of steps to its latest, and keeps its words, its start and what waits in it', async () => {
    const { pool, chat } = daemonWith(largeSession({ tasks: 5, messages: 6, steps: 0 }));
    const steps = Array.from({ length: 400 }, (_, i): PlannerTurnFrame[] => [
      { type: 'research_step', tool: 'read_file', args: `file-${i}`, toolCallId: `c${i}`, turnId: 'turn-1' },
      { type: 'research_step_done', turnId: 'turn-1', step: { ...STEP, id: `x${i}`, toolCallId: `c${i}`, result: 'z'.repeat(5000) } as never },
    ]).flat();
    const said: PlannerTurnFrame = { type: 'planner_text_delta', turnId: 'turn-1', segmentId: 'first', text: 'First I read it all.' };
    const asks = { type: 'approval_request', id: 'a1', kind: 'shell_command', subject: 'npm test', scope: 'npm' } as PlannerTurnFrame;
    vi.spyOn(pool, 'plannerTurn').mockReturnValue(turn([said, asks, ...steps], 6));
    const { bytes, answer } = await chat();
    expect(bytes).toBeLessThan(96 * KB);
    const { frames } = answer.plannerTurn!;
    expect(frames.slice(0, 3)).toEqual([expect.objectContaining({ type: 'planner_turn_started' }), said, asks]);
    expect(frames.at(-1)).toMatchObject({ step: { id: 'x399' } });
    expect(frames.length).toBeGreaterThan(20);
  });
});

describe('the plan of a session, asked for by itself', () => {
  it('has every task once with what its run says, and no word of the conversation', async () => {
    const { load, plan } = daemonWith(largeSession({ tasks: 40, messages: 40, steps: 10 }));
    const whole = (await load<AdoptSessionResponse>()).answer;
    const { bytes, answer } = await plan();
    const read = readPlanPart(null, answer)!;

    const expected = Object.fromEntries(Object.entries(whole.plan).filter(([key]) => !['conversationHistory', 'researchLog', 'plannerUsage', 'pendingTurns'].includes(key)));
    expect(read.plan).toEqual(expected);
    expect(read.run).toEqual(whole.run);
    expect(answer.position).toEqual(whole.position);
    expect(bytes).toBeLessThan((JSON.stringify(expected).length + JSON.stringify(whole.run).length) * 0.65);
  });

  it('is half of what the two were together for a very large session, with every task that may still run whole', async () => {
    const { load, plan, live } = daemonWith(largeSession({ tasks: 500 }));
    const whole = (await load<AdoptSessionResponse>()).answer;
    const { bytes, answer } = await plan();
    const read = readPlanPart(null, answer)!;
    expect(bytes).toBeLessThan((JSON.stringify(whole.plan.tasks).length + JSON.stringify(whole.run).length) * 0.65);
    expect(read.plan.tasks.map(({ id }) => id)).toEqual(live().tasks.map(({ id }) => id));
    expect(read.plan.tasks.at(-1)!.prompt).toBe(live().tasks.at(-1)!.prompt);
    expect(read.run.tasks.map(({ status }) => status)).toEqual(whole.run!.tasks.map(({ status }) => status));
  });

  it('is only the tasks that changed for a client that holds a reading', async () => {
    const { plan, live, edit } = daemonWith(largeSession({ tasks: 500 }));
    const first = (await plan()).answer;
    const held = readPlanPart(null, first)!;

    const same = await plan({ since: first.reading });
    expect(same.answer).toEqual({ ok: true, part: 'plan', position: first.position, reading: first.reading, since: first.reading, rows: [] });

    await edit('PUT', '/task-498', { title: 'Renamed' });
    await edit('POST', '', { title: 'Added', description: 'Added', prompt: 'Do it.', type: 'ai', dependencies: [], assignedRunner: 'codex' });
    const next = await plan({ since: first.reading });
    expect(next.bytes).toBeLessThan(40 * KB);
    expect(next.answer.rows.map(({ task }) => task.title)).toContain('Renamed');
    const read = readPlanPart(held, next.answer)!;
    expect(read.plan.tasks.map(({ id }) => id)).toEqual(live().tasks.map(({ id }) => id));
    expect(read.plan.tasks[498]!.title).toBe('Renamed');
    expect(read.run.tasks.at(-1)!.title).toBe('Added');
    expect(next.answer.runTasks).toBeUndefined();
    expect(readPlanPart(null, (await plan()).answer)).toEqual({ ...read, reading: expect.any(String) });
  });

  it('tells the run\'s tasks beside the plan\'s when they are not the same ones', async () => {
    const { pool, plan } = daemonWith(largeSession({ tasks: 5, messages: 2, steps: 0 }));
    await plan();
    const run = pool.runSnapshot('s1')!;
    vi.spyOn(pool, 'runSnapshot').mockReturnValue({ ...run, tasks: run.tasks.slice(1) });
    const read = readPlanPart(null, (await plan()).answer)!;
    expect(read.plan.tasks).toHaveLength(5);
    expect(read.run.tasks.map(({ id }) => id)).toEqual(['task-1', 'task-2', 'task-3', 'task-4']);
  });

  it('is whole for a reading that was forgotten since, though another was given its place', async () => {
    const { root, plan, edit, load } = daemonWith(largeSession({ tasks: 4, messages: 2, steps: 0 }));
    const held = readPlanPart(null, (await plan()).answer)!;
    await edit('PUT', '/task-3', { title: 'Renamed' });
    // As many other sessions as are remembered, and then this one again for another phone.
    for (let i = 0; i < 16; i++) {
      saveSession(largeSession({ tasks: 1, messages: 2, steps: 0 }), 'Goal', root, `o${i}`);
      await load({ part: 'plan' }, `o${i}`);
    }
    await plan();
    const read = readPlanPart(held, (await plan({ since: held.reading })).answer)!;
    expect(read.plan.tasks[3]!.title).toBe('Renamed');
  });

  it('tells every task again once the run\'s tasks are the plan\'s after they were not', async () => {
    const { pool, plan } = daemonWith(largeSession({ tasks: 3, messages: 2, steps: 0 }));
    await plan();
    const run = pool.runSnapshot('s1')!;
    const apart = vi.spyOn(pool, 'runSnapshot').mockReturnValue({ ...run, tasks: run.tasks.slice(1) });
    const held = readPlanPart(null, (await plan()).answer)!;
    apart.mockRestore();
    expect(readPlanPart(held, (await plan({ since: held.reading })).answer)!.run.tasks).toHaveLength(3);
  });

  it('is whole for a reading it does not know, another daemon\'s or one long gone', async () => {
    const { plan } = daemonWith(largeSession({ tasks: 5, messages: 2, steps: 0 }));
    for (const reading of ['another.1', 'x', `${(await plan()).answer.position.stream}.99`]) {
      const { answer } = await plan({ since: reading });
      expect(answer.since).toBeUndefined();
      expect(answer.rows).toHaveLength(5);
    }
  });
});

it('answers a client that asks for no part, or for one this daemon does not have, with the whole session', async () => {
  const { load } = daemonWith(largeSession({ tasks: 5, messages: 4, steps: 0 }));
  for (const query of [{}, { part: 'something-newer' }] as Record<string, string>[]) {
    const { answer } = await load<AdoptSessionResponse>(query);
    expect(answer).not.toHaveProperty('part');
    expect(answer.plan.tasks).toHaveLength(5);
    expect(answer.plan.conversationHistory).toHaveLength(4);
  }
});
