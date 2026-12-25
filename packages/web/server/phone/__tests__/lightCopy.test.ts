import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import {
  EMPTY_RUN, beforeOpenTurn, fromTranscript, reduceRun, saveSession,
  type AdoptSessionResponse, type LegacyPlanState, type PlannerTurnReplay, type RunView, type SessionMessage, type SessionResponse, type SurfacePlan,
} from '@ordewell/core';
import { removeDir } from '@ordewell/core/testing';
import { createApp } from '../../app';
import { OrchestratorPool } from '../../pool/orchestratorPool';
import { METERED_HEADER } from '../../ws/metered';
import { EARLIER_NOTE, PROMPT_NOTE, frameForPhone, sessionForPhone } from '../lightCopy';
import { largeSession } from './largeSession';

const MB = 1024 * 1024;
const roots: string[] = [];
const pools: OrchestratorPool[] = [];
afterEach(async () => {
  for (const pool of pools.splice(0)) pool.destroyAll();
  for (const root of roots.splice(0)) await removeDir(root);
});

/** A daemon that holds `plan`, asked as a phone's link asks it, or as any other client does. */
function daemonWith(plan: LegacyPlanState) {
  const root = mkdtempSync(join(tmpdir(), 'ordewell-light-'));
  mkdirSync(join(root, '.git'));
  roots.push(root);
  saveSession(plan, 'Goal', root, 's1');
  const pool = new OrchestratorPool({ accountLimitCollectors: () => [] });
  pools.push(pool);
  const app = createApp(pool, { port: 1, token: 'token', tokenFile: 'token' });
  const read = async <T>(method: 'GET' | 'POST', phone: boolean) => {
    const path = `/api/sessions/s1${method === 'POST' ? '/load' : ''}?workspace=${encodeURIComponent(root)}`;
    const response = await app.request(`http://127.0.0.1:1${path}`, { method, headers: { host: '127.0.0.1:1', authorization: 'Bearer token', ...(phone ? { [METERED_HEADER]: '1' } : {}) } });
    const text = await response.text();
    expect(response.status, text.slice(0, 200)).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    return { bytes: text.length, answer: JSON.parse(text) as T };
  };
  return { pool, read, load: (phone: boolean) => read<AdoptSessionResponse>('POST', phone) };
}

const drawn = (plan: Pick<SurfacePlan, 'conversationHistory' | 'researchLog'>) =>
  fromTranscript(plan.conversationHistory, plan.researchLog).blocks.map((block) => ('text' in block ? block.text : ''));

describe('a very large session, asked for by a phone', () => {
  it('comes as its recent part, a twentieth of the whole, with a line where it was cut', async () => {
    const { load } = daemonWith(largeSession());
    const whole = await load(false);
    const light = await load(true);

    expect(whole.bytes).toBeGreaterThan(15 * MB);
    expect(light.bytes).toBeLessThan(MB);
    const lines = drawn(light.answer.plan);
    expect(lines[0]).toBe(EARLIER_NOTE);
    expect(lines.filter((line) => line === EARLIER_NOTE)).toHaveLength(1);
    // The newest messages are all there, each once and in order, back to where it was cut.
    const said = lines.flatMap((line) => /^Message (\d+)\./.exec(line)?.[1] ?? []).map(Number);
    expect(said.length).toBeGreaterThan(20);
    expect(said).toEqual(Array.from({ length: said.length }, (_, i) => 1700 - said.length + i));
    // And the steps between them, back to the same moment.
    const research = light.answer.plan.researchLog ?? [];
    expect(research.at(-1)?.id).toBe('step-4299');
    expect(research[1]!.timestamp >= whole.answer.plan.conversationHistory![1699 - said.length]!.timestamp).toBe(true);
  });

  it('keeps every task, whole while it may still run or be changed, and the last that settled', async () => {
    const { load } = daemonWith(largeSession());
    const { answer } = await load(true);

    expect(answer.plan.tasks.map(({ id, status }) => [id, status])).toEqual(Array.from({ length: 450 }, (_, i) => [`task-${i}`, i < 445 ? 'completed' : 'pending']));
    for (const tasks of [answer.plan.tasks, answer.run!.tasks]) {
      expect(tasks[449]?.prompt).toMatch(/^Prompt 449\./);
      expect(tasks[430]?.prompt).toMatch(/^Prompt 430\./);
      expect(tasks[430]?.handoff?.findings).toHaveLength(1);
      expect(tasks[3]?.handoff).toMatchObject({ findings: [], findingCount: 1 });
      expect(tasks[3]?.handoff?.summary).toMatch(/^Handoff 3\..*the rest is on the computer\)$/);
      expect(tasks[3]?.verdict).toMatchObject({ outcome: 'pass' });
    }
    expect(answer.plan.tasks[3]?.prompt).toBe(PROMPT_NOTE);
    expect(answer.run!.tasks[3]?.prompt).toBeNull();
  });

  it('is as short when the session is only read, as where another window holds it', async () => {
    const { read } = daemonWith(largeSession());
    const { bytes, answer } = await read<SessionResponse>('GET', true);

    expect(bytes).toBeLessThan(MB);
    expect(drawn(answer.conversation!)[0]).toBe(EARLIER_NOTE);
    expect(answer.meta.taskCount).toBe(450);
  });

  it('is never cut below its newest message, however long that is', () => {
    const plan = { ...largeSession({ tasks: 1, steps: 0, messages: 3 }) };
    plan.conversationHistory![2]!.content = `Newest. ${'w'.repeat(600_000)}`;
    const answer = JSON.parse(sessionForPhone({ ok: true, goal: '', plan } as unknown as AdoptSessionResponse)) as AdoptSessionResponse;

    expect(drawn(answer.plan).map((line) => line.length)).toEqual([EARLIER_NOTE.length, plan.conversationHistory![2]!.content.length]);
  });

  it('joins a planner turn that runs where it stands, no message lost or drawn twice', () => {
    const plan = largeSession({ tasks: 1, messages: 1000, steps: 0 });
    // The turn's own prompt is written already: it is the turn that draws it.
    const plannerTurn: PlannerTurnReplay = { turnId: 't', frames: [], transcriptFrom: 999 };
    const answer = JSON.parse(sessionForPhone({ ok: true, goal: '', plan, plannerTurnId: 't', plannerTurn } as unknown as AdoptSessionResponse)) as AdoptSessionResponse;

    const lines = drawn(beforeOpenTurn(answer.plan, answer.plannerTurn));
    expect(lines[0]).toBe(EARLIER_NOTE);
    expect(lines.at(-1)).toMatch(/^Message 998\./);
  });
});

describe('where a very large session is cut', () => {
  const light = (plan: LegacyPlanState, more: object = {}) => JSON.parse(sessionForPhone({ plan, ...more } as unknown as AdoptSessionResponse)) as AdoptSessionResponse;
  const step = (i: number, subagentId?: string) => ({ ...largeSession({ tasks: 1, messages: 1, steps: 1 }).researchLog![0]!, id: `s${i}`, toolCallId: `c${i}`, timestamp: new Date(Date.UTC(2026, 1, 1, 0, 0, i)).toISOString(), ...(subagentId ? { subagentId } : {}) });
  const said = (role: 'user' | 'assistant', content: string, second: number, more: object = {}) => ({ role, content, timestamp: new Date(Date.UTC(2026, 1, 1, 0, 0, second)).toISOString(), ...more });
  const plan = (history: unknown[], research: unknown[]) => ({ ...largeSession({ tasks: 1, messages: 0, steps: 0 }), conversationHistory: history, researchLog: research }) as unknown as LegacyPlanState;

  it('keeps a long subagent as its own row, and the question it worked on', () => {
    const steps = Array.from({ length: 400 }, (_, i) => step(i + 2, 'sub'));
    const subagent = { id: 'e', type: 'subagent', subagentId: 'sub', brief: 'Look around', outcome: 'done', digest: 'Found it', timestamp: step(1).timestamp };
    const { conversationHistory, researchLog } = light(plan([said('user', 'Q', 0), said('assistant', 'A', 500)], [subagent, ...steps])).plan;
    const { blocks } = fromTranscript(conversationHistory, researchLog);
    expect(blocks.map(({ type }) => type)).toEqual(['message', 'subagent', 'message']);
  });

  it('leaves a transcript that was condensed as it reads, with a turn running in it', () => {
    const history = [said('assistant', 'Summary', 0, { kind: 'compaction' }), said('user', 'Q', 10), said('assistant', 'A kept', 900)];
    const answer = light(plan(history, Array.from({ length: 800 }, (_, i) => step(i + 11))), { plannerTurnId: 't', plannerTurn: { turnId: 't', frames: [], transcriptFrom: 3 } });
    expect(beforeOpenTurn(answer.plan, answer.plannerTurn).conversationHistory).toEqual(history);
    expect(fromTranscript(answer.plan.conversationHistory, answer.plan.researchLog).blocks[0]?.type).toBe('compaction');
  });

  it('puts no line in a conversation that is only told a new plan', () => {
    const whole = largeSession({ steps: 0 });
    const frame = { type: 'plan_generated', plan: whole, goal: '', runners: [] } as unknown as SessionMessage;
    const short = JSON.parse(frameForPhone(frame, JSON.stringify(frame))) as { plan: LegacyPlanState };
    expect(short.plan.conversationHistory!.at(-1)).toEqual(whole.conversationHistory!.at(-1));
    expect(JSON.stringify(short)).not.toContain(EARLIER_NOTE);
  });

  it('keeps whole what a loop goes over again, and what ended last wherever it stands in the plan', () => {
    const whole = largeSession();
    Object.assign(whole.tasks[2]!, { attemptUsage: [{ attempt: 1, endedAt: '2026-06-01T00:00:00.000Z' }] });
    Object.assign(whole.tasks[449]!, { loop: { body: ['task-7'], maxRounds: 5 } });
    const { tasks } = light(whole).plan;
    expect([tasks[2], tasks[7], tasks[8]].map((task) => task?.prompt === PROMPT_NOTE)).toEqual([false, false, true]);
  });
});

describe('any other read', () => {
  it('of a session small enough is the same for a phone, to the last byte', async () => {
    const { load } = daemonWith(largeSession({ tasks: 30, messages: 40, steps: 20 }));
    expect((await load(true)).answer).toEqual((await load(false)).answer);
  });
});

describe('what a very large session tells while a phone follows', () => {
  function socket() {
    const sent: string[] = [];
    return { ws: { OPEN: 1, readyState: 1, bufferedAmount: 0, send: (payload: string) => { sent.push(payload); } } as unknown as WebSocket, sent };
  }

  it('is shorter on the phone alone, under the same number', async () => {
    const { pool, load } = daemonWith(largeSession());
    const { answer } = await load(false);
    const [phone, desktop] = [socket(), socket()];
    pool.meter(phone.ws);
    for (const { ws } of [phone, desktop]) pool.subscribe('s1', ws);
    const update: SessionMessage = { type: 'status_update', tasks: answer.run!.tasks as unknown as Extract<SessionMessage, { type: 'status_update' }>['tasks'] };
    const door = pool as unknown as { broadcast(id: string, workspace: string | undefined, message: SessionMessage): void };
    door.broadcast('s1', undefined, update);

    const [short, whole] = [phone, desktop].map(({ sent }) => sent.at(-1)!);
    expect(whole!.length).toBeGreaterThan(MB);
    expect(short!.length).toBeLessThan(whole!.length / 3);
    const [a, b] = [short, whole].map((frame) => JSON.parse(frame!) as { type: string; stream: string; seq: number; tasks: { status: string }[] });
    expect([a!.type, a!.stream, a!.seq]).toEqual([b!.type, b!.stream, b!.seq]);
    expect(a!.tasks.map(({ status }) => status)).toEqual(b!.tasks.map(({ status }) => status));
    expect(phone.sent).toHaveLength(desktop.sent.length);
  });

  it('greets it with a run that is small enough to follow at once', async () => {
    const { load } = daemonWith(largeSession());
    const { answer } = await load(false);
    const frame = { type: 'run_snapshot' as const, sessionId: 's1', view: answer.run as RunView };
    const whole = JSON.stringify(frame);
    const short = frameForPhone(frame, whole);

    expect(whole.length).toBeGreaterThan(MB);
    expect(short.length).toBeLessThan(MB / 2);
    // Read by the app's own fold: every task is there, and the next status lands on it.
    const { view } = JSON.parse(short) as { view: RunView };
    const next = reduceRun({ ...EMPTY_RUN, ...view }, { type: 'task_started', taskId: 'task-446', order: 447, title: 'Task 446', runner: 'codex' });
    expect(next.tasks).toHaveLength(450);
    expect(next.tasks[446]?.status).toBe('in_progress');
  });
});
