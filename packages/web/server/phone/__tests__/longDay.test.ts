import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { E2eStore, type Escalation, type EscalationKind, type SessionMessage } from '@ordewell/core';
import { removeDir } from '@ordewell/core/testing';
import { PhoneNotices } from '../phoneNotices';
import { Phones } from '../phones';
import { sendNotice } from '../sendNotice';
import { NoticePhone, TestPush } from './testPush';

/*
 * A long day at Act, played in fake time against the stand-in push endpoint
 * (ADR-0088, "What is told"): 40 tasks in four pieces the planner starts one
 * after the other, five failures it solves, two questions and one approval the
 * person answers from the phone. What rings is counted at the endpoint.
 */

const S = 1_000;

let dir: string;
let push: TestPush;
let notices: PhoneNotices;
let phone: NoticePhone;
let underway = 0;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ordewell-day-'));
  push = await TestPush.start();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: Date.parse('2026-06-01T08:00:00Z') });
  const store = new E2eStore(join(dir, 'e2e'));
  phone = new NoticePhone(store, 'mine');
  notices = new PhoneNotices({
    phones: new Phones({ relay: 'wss://relay.example', store }), store, endpoint: push.url, random: () => 0,
    send: async (notice) => { underway += 1; try { return await sendNotice(notice); } finally { underway -= 1; } },
  });
});
afterEach(async () => {
  notices.stop();
  vi.useRealTimers();
  await push.stop();
  await removeDir(dir);
});

const wait = (task: number, kind: EscalationKind): Escalation => ({
  id: `${kind}:${task}`, kind, task: { id: `t${task}`, ref: `#${task}`, title: `Task ${task}` }, reason: 'r', options: [],
});

/** Minutes a task takes, those between a failure and what its planner does of it, and those a person takes to answer. */
const TASK = 12;
const FAILS: ReadonlyMap<number, number> = new Map([[4, 3], [11, 14], [17, 6], [26, 25], [33, 12]]);
const ASKS: ReadonlyMap<number, [EscalationKind, number]> = new Map([[8, ['checkpoint', 9]], [22, ['approval', 11]], [37, ['input', 7]]]);
const PIECE = 10;
/** Minutes the planner thinks between two pieces. */
const BETWEEN = [4, 13, 2];

it('rings for the two questions, the approval and the end, and for nothing else', async () => {
  const waits: Escalation[] = [];
  const session = {
    currentGoal: 'Ship it', supervisorActs: true, plannerAtWork: false, works: false,
    get waitsForPerson() { return !this.works && !this.plannerAtWork; },
    escalations: () => [...waits],
  };
  const say = (message: SessionMessage) => notices.said('s1', message);
  const status = () => say({ type: 'status_update', tasks: [], escalations: [...waits] });
  const pass = async (minutes: number) => {
    for (let i = 0; i < minutes * 12; i++) {
      await vi.advanceTimersByTimeAsync(5 * S);
      while (underway > 0) await new Promise((resolve) => { setImmediate(resolve); });
    }
  };
  const until = (one: Escalation) => { waits.push(one); status(); return () => { waits.splice(waits.indexOf(one), 1); status(); }; };

  notices.opened('s1', '/work', session);
  for (let task = 1; task <= 40; task++) {
    session.works = true;
    say({ type: 'task_started', taskId: `t${task}`, order: task, title: `Task ${task}`, runner: 'codex' });
    await pass(TASK);
    const solves = FAILS.get(task);
    if (solves !== undefined) {
      // The rest works on; the planner is woken, looks, and retries it.
      const solved = until(wait(task, 'failed'));
      session.plannerAtWork = true;
      await pass(solves);
      session.plannerAtWork = false;
      solved();
    }
    const asks = ASKS.get(task);
    if (asks) {
      const answered = until(wait(task, asks[0]));
      await pass(asks[1]);
      // Today's code has it; what it is compared with did not.
      (notices as { phoneOpened?: (id: string) => void }).phoneOpened?.('s1');
      answered();
    }
    if (task % PIECE > 0) continue;
    session.works = false;
    session.plannerAtWork = task < 40;
    say({ type: 'run_concluded', summary: { total: task, completed: task, failed: 0, blocked: 0, skipped: 0 } });
    await pass(BETWEEN[task / PIECE - 1] ?? 60);
    session.plannerAtWork = false;
  }

  const rang = push.sent.map(({ message }) => phone.open(message.ciphertext)).map(({ ts, kind, body }) => `${new Date(ts * S).toISOString().slice(11, 16)} ${kind}: ${body}`);
  expect(rang.map((line) => line.slice(6))).toEqual([
    'needs-you: #8 Task 8: It asks you a question.', 'needs-you: #22 Task 22: It waits for you.', 'needs-you: #37 Task 37: It waits for you.', 'finished: The run ended.',
  ]);
  // One place on the phone for all of them.
  expect(new Set(push.sent.map(({ message }) => message.collapse)).size).toBe(1);
}, 60_000);
