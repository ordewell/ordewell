import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { WebSocket } from 'ws';
import {
  DaemonStream, EMPTY_CONVERSATION, coalesceTaskLog, reduceConversation, saveSession,
  type ConversationView, type DaemonFrame, type LegacyPlanState, type SessionMessage, type SessionNotice, type StreamStamp, type TaskLogEvent,
} from '@ordewell/core';
import { MAX_HELD_BYTES } from '../heldStream';
import { OrchestratorPool } from '../orchestratorPool';

/*
 * A phone reaches the daemon through a relay that counts every frame
 * (ADR-0090, "Fewer frames"). While one follows a session, what streams there
 * is told in fewer frames, each one an ordinary numbered broadcast.
 */

const roots: string[] = [];
const pools: OrchestratorPool[] = [];
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  for (const pool of pools.splice(0)) pool.destroyAll();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.useRealTimers();
});

function openPool(): OrchestratorPool {
  const root = mkdtempSync(join(tmpdir(), 'ordewell-metered-'));
  mkdirSync(join(root, '.git'));
  roots.push(root);
  const plan: LegacyPlanState = { status: 'approved', tasks: [], runners: ['codex'], generatedAt: '', lastUpdated: '' };
  saveSession(plan, 'Goal', root, 's1');
  const pool = new OrchestratorPool({ accountLimitCollectors: () => [] });
  pools.push(pool);
  pool.adoptSavedSession('s1', root);
  return pool;
}

// The pool's one door for a session's frames; the Session reaches it through its broadcaster.
function broadcastOf(pool: OrchestratorPool): (message: SessionMessage) => void {
  const door = pool as unknown as { broadcast(id: string, workspace: string | undefined, message: SessionMessage): void };
  return (message) => door.broadcast('s1', undefined, message);
}

type Frame = Record<string, unknown> & { type: string };

function socket() {
  const frames: Frame[] = [];
  const ws = { OPEN: 1, readyState: 1, bufferedAmount: 0, send: (payload: string) => frames.push(JSON.parse(payload) as Frame) };
  return { ws: ws as unknown as WebSocket, frames, broadcasts: () => frames.filter((f) => f.stream !== undefined && f.type !== 'account_limits') };
}

function follow(pool: OrchestratorPool, metered: boolean) {
  const one = socket();
  if (metered) pool.meter(one.ws);
  pool.subscribe('s1', one.ws);
  return one;
}

const text = (t: string, segmentId = 'seg'): SessionMessage => ({ type: 'planner_text_delta', turnId: 'turn', segmentId, text: t });
const out = (taskId: string, t: string): SessionMessage => ({ type: 'task_output', taskId, text: t });
const log = (taskId: string, t: string, attempt = 1): SessionMessage => ({ type: 'task_log', taskId, attempt, events: [{ type: 'text_delta', runId: 'r', text: t }] });
const shown = (frames: Frame[]) => frames.map((f) => `${f.type}:${(f.text ?? '') as string}`);

describe('a session a metered socket follows', () => {
  it('tells the first piece at once and gathers what follows it quickly', () => {
    const pool = openPool();
    const phone = follow(pool, true);
    const tell = broadcastOf(pool);

    tell(text('One'));
    expect(shown(phone.broadcasts())).toEqual(['planner_text_delta:One']);
    tell(text(' two')); tell(text(' three'));
    expect(phone.broadcasts()).toHaveLength(1);
    vi.advanceTimersByTime(250);

    expect(phone.broadcasts()).toMatchObject([{ text: 'One', seq: 1 }, { type: 'planner_text_delta', turnId: 'turn', segmentId: 'seg', text: ' two three', seq: 2 }]);
  });

  it('accounts for what it holds in every position it gives, so a client that reads the session does not draw it again', () => {
    const pool = openPool();
    const phone = follow(pool, true);
    const tell = broadcastOf(pool);
    tell(text('One')); tell(text(' two'));

    // The read a client makes takes the session, which holds ' two', and this in one tick.
    const { seq } = pool.streamPosition('s1');
    vi.advanceTimersByTime(1000);

    expect(phone.broadcasts().filter((f) => (f.seq as number) > seq)).toEqual([]);
    expect(shown(phone.broadcasts())).toEqual(['planner_text_delta:One', 'planner_text_delta: two']);
  });

  it('never holds back what a person acts on, and tells what came before it first', () => {
    const urgent: SessionMessage[] = [
      { type: 'approval_request', id: 'a', kind: 'shell_command', subject: 'npm test', scope: 's' },
      { type: 'planner_message', content: 'Which one?', timestamp: 't', turnId: 'turn' },
      { type: 'planner_turn_ended', turnId: 'turn', outcome: 'error' },
      { type: 'status_update', tasks: [] },
      { type: 'checkpoint', taskId: 'a', taskTitle: 'A', summary: 'look' },
      { type: 'execution_stopped' },
      { type: 'task_log', taskId: 'a', attempt: 1, events: [{ type: 'approval_requested', approvalId: 'x', tool: 'shell', args: '{}', allowForTask: false }] },
      { type: 'task_log', taskId: 'a', attempt: 1, events: [{ type: 'text_delta', text: 'last words' }, { type: 'error', message: 'it broke' }] },
      { type: 'task_log', taskId: 'a', attempt: 1, events: [{ type: 'turn_end', reason: 'completed' }] },
    ];
    for (const message of urgent) {
      const pool = openPool();
      const phone = follow(pool, true);
      const tell = broadcastOf(pool);
      tell(text('One')); tell(text(' two')); tell(out('a', 'x'));

      tell(message);

      expect(shown(phone.broadcasts().slice(0, 3)), message.type).toEqual(['planner_text_delta:One', 'planner_text_delta: two', 'task_output:x']);
      expect(phone.broadcasts()[3], message.type).toMatchObject(message);
      expect(phone.broadcasts().map((f) => f.seq)).toEqual([1, 2, 3, 4]);
    }
  });

  it('tells at most a few frames a second of a reply that streams 30 events a second, none of it late or lost', () => {
    const pool = openPool();
    const phone = follow(pool, true);
    const tell = broadcastOf(pool);
    const words = Array.from({ length: 300 }, (_, i) => `w${i} `);

    for (const [i, word] of words.entries()) {
      tell(text(word));
      vi.advanceTimersByTime(33);
      // No word is out for longer than a window.
      const told = phone.broadcasts().map((f) => f.text).join('');
      expect(told.length).toBeGreaterThanOrEqual(words.slice(0, Math.max(0, i - 8)).join('').length);
    }
    vi.advanceTimersByTime(250);

    expect(phone.broadcasts().map((f) => f.text).join('')).toBe(words.join(''));
    expect(phone.broadcasts().length).toBeLessThanOrEqual(42);
  });

  it('gathers each of several tasks at work at once', () => {
    const pool = openPool();
    const phone = follow(pool, true);
    const tell = broadcastOf(pool);
    tell(text('start'));
    for (let i = 0; i < 20; i += 1) for (const task of ['a', 'b', 'c']) { tell(log(task, `${i};`)); tell(out(task, `${i},`)); }
    vi.advanceTimersByTime(250);

    const counted = Array.from({ length: 20 }, (_, i) => i);
    const gathered = phone.broadcasts().slice(1);
    expect(gathered).toHaveLength(6);
    expect(gathered[0]).toMatchObject({ type: 'task_log', taskId: 'a', attempt: 1, events: [{ type: 'text_delta', runId: 'r', text: counted.map((i) => `${i};`).join('') }] });
    expect(gathered[1]).toMatchObject({ type: 'task_output', taskId: 'a', text: counted.map((i) => `${i},`).join('') });
  });

  it('holds no more than one frame carries, however much streams', () => {
    const pool = openPool();
    const phone = follow(pool, true);
    const tell = broadcastOf(pool);
    const pieces = Array.from({ length: 200 }, (_, i) => `${i}`.padEnd(1000, 'é"'));
    for (const piece of pieces) tell(text(piece));
    tell(text('x'.repeat(MAX_HELD_BYTES * 3)));

    // Nothing waited for the clock but what is under the limit, which here is nothing: the last piece was too large to hold.
    expect(phone.broadcasts().map((f) => f.text).join('')).toBe(pieces.join('') + 'x'.repeat(MAX_HELD_BYTES * 3));
    for (const frame of phone.broadcasts().slice(0, -1)) expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThan(MAX_HELD_BYTES + 200);
  });

  it('is told that its planner lives now and then, not at each line a harness prints', () => {
    const pool = openPool();
    const phone = follow(pool, true);
    const tell = broadcastOf(pool);
    tell(text('One'));
    for (let i = 0; i < 300; i += 1) { tell({ type: 'planner_liveness' }); tell(text('.')); vi.advanceTimersByTime(33); }
    vi.advanceTimersByTime(250);

    const types = phone.broadcasts().map((f) => f.type);
    expect(types.filter((type) => type === 'planner_liveness')).toHaveLength(2);
    // And it does not cut what is being gathered into pieces.
    expect(types.length).toBeLessThanOrEqual(46);
  });

  it('goes back to one frame a piece once the phone has gone', () => {
    const pool = openPool();
    const phone = follow(pool, true);
    const desktop = follow(pool, false);
    const tell = broadcastOf(pool);
    tell(text('One')); tell(text(' two'));
    pool.unsubscribe('s1', phone.ws);

    tell(text(' three')); tell(text(' four'));
    vi.advanceTimersByTime(1000);

    expect(shown(desktop.broadcasts())).toEqual(['planner_text_delta:One', 'planner_text_delta: two', 'planner_text_delta: three', 'planner_text_delta: four']);
  });

  it('leaves a session no phone follows as it is', () => {
    const pool = openPool();
    const desktop = follow(pool, false);
    const tell = broadcastOf(pool);
    tell(text('One')); tell(text(' two')); tell({ type: 'planner_liveness' }); tell({ type: 'planner_liveness' }); tell(log('a', 'x')); tell(log('a', 'y'));

    expect(desktop.broadcasts().map((f) => f.seq)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('tells what it holds before its session is replaced', () => {
    const pool = openPool();
    const phone = follow(pool, true);
    const tell = broadcastOf(pool);
    tell(text('One')); tell(text(' two'));
    pool.destroy('s1');

    expect(shown(phone.broadcasts().slice(0, 2))).toEqual(['planner_text_delta:One', 'planner_text_delta: two']);
  });
});

/** A client as every surface reads a daemon's socket, the installed phone app's page included: it counts the reads a gap makes it do. */
class Client extends DaemonStream<StreamStamp> {
  view: ConversationView = EMPTY_CONVERSATION;
  readonly outputs: Record<string, string> = {};
  readonly logs: Record<string, TaskLogEvent[]> = {};
  reads = 0;

  constructor() {
    super(async () => { this.reads += 1; return { stream: '', seq: 0 }; }, () => undefined);
    this.assumeWhole();
  }

  protected tree(): void {}
  protected limits(): void {}
  protected snapshot(): void {}
  protected loaded(): undefined { return undefined; }
  protected broadcast(frame: SessionMessage | SessionNotice): void {
    if (frame.type === 'notice') return;
    if (frame.type === 'task_output') this.outputs[frame.taskId] = (this.outputs[frame.taskId] ?? '') + frame.text;
    else if (frame.type === 'task_log') this.logs[frame.taskId] = coalesceTaskLog([...(this.logs[frame.taskId] ?? []), ...frame.events]);
    else this.view = reduceConversation(this.view, frame);
  }
}

describe('a client that knows nothing of it', () => {
  it('ends with the very view it has of each piece told alone, and finds no gap', () => {
    const turn: SessionMessage[] = [
      { type: 'planner_turn_started', turnId: 'turn', prompt: 'Go' },
      { type: 'subagent_started', turnId: 'turn', subagentId: 'sub1', brief: 'look' },
      { type: 'subagent_started', turnId: 'turn', subagentId: 'sub2', brief: 'look too' },
    ];
    const stream: SessionMessage[] = [];
    for (let i = 0; i < 240; i += 1) {
      const segment = `seg${Math.floor(i / 40)}`;
      const think = (subagentId?: string): SessionMessage => ({ type: 'planner_thinking_delta', turnId: 'turn', ...(subagentId ? { subagentId } : {}), text: `t${i} ` });
      stream.push([text(`p${i} `, segment), think(), think('sub1'), think('sub2'), log('a', `a${i} `), log('b', `b${i} `), out('a', `o${i} `), text(`q${i} `, segment)][(i * 5) % 8]);
      if (i % 17 === 0) stream.push({ type: 'planner_liveness' });
      if (i % 29 === 0) stream.push({ type: 'research_step', tool: 'read', args: `${i}`, toolCallId: `c${i}`, turnId: 'turn' });
      if (i % 47 === 0) stream.push({ type: 'task_log', taskId: 'a', attempt: 1, events: [{ type: 'tool_call', id: `t${i}`, name: 'read', args: '{}' }] });
      if (i % 61 === 0) stream.push({ type: 'planner_text_retracted', turnId: 'turn', segmentId: segment });
      if (i % 71 === 0) stream.push({ type: 'plan_token', turnId: 'turn', segmentId: 'plan', token: `{${i}` }, { type: 'plan_token', turnId: 'turn', segmentId: 'plan', token: '}' });
    }
    const played = (metered: boolean) => {
      const pool = openPool();
      const one = follow(pool, metered);
      const tell = broadcastOf(pool);
      for (const message of [...turn, ...stream]) { tell(message); vi.advanceTimersByTime(7); }
      vi.advanceTimersByTime(1000);
      const client = new Client();
      for (const frame of one.broadcasts()) client.receive(frame as unknown as DaemonFrame);
      return { client, frames: one.broadcasts() };
    };
    const gathered = played(true);
    const alone = played(false);

    expect(gathered.frames.length).toBeLessThan(alone.frames.length * 0.6);
    expect(gathered.frames.map((f) => f.seq)).toEqual(gathered.frames.map((_, i) => i + 1));
    expect(gathered.client.reads).toBe(0);
    const drawn = ({ view, outputs, logs }: Client) => ({ view, outputs, logs });
    expect(drawn(gathered.client)).toEqual(drawn(alone.client));
  });
});
