import { describe, expect, it, vi } from 'vitest';
import type { LegacyPlanState, PlanSender } from '../../models/Task';
import { PlanTurns, type PlanTurnsHost, type TurnPrompt } from '../PlanTurns';
import { PlannerTurnStoppedError } from '../PlannerConversation';
import type { TryAdmission } from '../TurnGate';
import { flushMicrotasks } from '../../testing';

/*
 * Two clients on one session (ADR-0084 M8): the messages waiting for the
 * planner are one queue every client is told of, and one client's Stop leaves
 * the other's in it.
 */
const laptop: PlanSender = { client: 'laptop' };
const desktop: PlanSender = { client: 'desktop' };

function session(saved: Partial<LegacyPlanState> = {}) {
  const now = '2026-10-11T00:00:00Z';
  const plan: LegacyPlanState = { tasks: [], generatedAt: now, status: 'approved', runners: ['claude-code'], lastUpdated: now, ...saved };
  const turns: { prompt: TurnPrompt; land(): void; fail(err: unknown): void }[] = [];
  const told: string[][] = [];
  const host = {
    plan: () => plan,
    conversationBusy: () => false,
    mayWake: () => true,
    mayReport: () => true,
    persist: vi.fn(),
    announce: vi.fn(),
    interrupt: vi.fn(),
    holdStarts: () => () => {},
    resumeStarts: async () => {},
    run: (prompt: TurnPrompt, { taken }: { taken: () => void }) => new Promise<LegacyPlanState>((resolve, reject) => {
      turns.push({ prompt, land: () => { taken(); resolve(plan); }, fail: reject });
    }),
    notice: vi.fn(),
    tryAdmit: (): TryAdmission => ({ kind: 'admitted' }),
    plannerRunner: () => 'claude-code' as const,
    stoppedByUser: () => false,
    queueChanged: () => told.push(queue.waitingMessages().map((m) => m.text)),
  } satisfies PlanTurnsHost;
  const queue = new PlanTurns(host);
  const waiting = () => queue.waitingMessages().map((m) => [m.text, m.sender?.client]);
  return { queue, plan, turns, told, host, waiting };
}

const say = (text: string, sender: PlanSender) => ({ source: 'user' as const, text, sender });
/** The turn the others queue behind; its own end is not what a test reads. */
const opening = (queue: PlanTurns): void => { queue.enqueue(say('plan it', laptop)).catch(() => {}); };

describe('the queue both clients see', () => {
  it('holds what each queues during a turn, and tells of every change', async () => {
    const { queue, turns, told, waiting } = session();
    opening(queue);

    queue.queue(say('and test it', laptop));
    queue.queue(say('use sqlite', desktop));

    expect(waiting()).toEqual([['and test it', 'laptop'], ['use sqlite', 'desktop']]);
    expect(told.at(-1)).toEqual(['and test it', 'use sqlite']);

    turns[0].land();
    await flushMicrotasks();

    expect(turns[1].prompt.text).toBe('and test it\nuse sqlite');
    expect(waiting()).toEqual([]);
    expect(told.at(-1)).toEqual([]);
  });

  it('shows a plain send that arrived mid-turn too', () => {
    const { queue, waiting } = session();
    opening(queue);
    void queue.enqueue(say('also this', desktop));
    expect(waiting()).toEqual([['also this', 'desktop']]);
  });

  it('lets any client take one back, whoever queued it', async () => {
    const { queue, turns, waiting } = session();
    opening(queue);
    const id = queue.queue(say('use sqlite', desktop));

    expect(queue.remove(id)).toEqual({ text: 'use sqlite' });
    expect(queue.remove(id)).toBeUndefined();
    expect(waiting()).toEqual([]);

    turns[0].land();
    await flushMicrotasks();
    expect(turns).toHaveLength(1);
  });

  it('gives Send now everything queued, to go in the forced message', async () => {
    const { queue, waiting } = session();
    opening(queue);
    queue.queue(say('one', laptop));
    queue.queue(say('two', desktop));

    expect(queue.takeAll().texts).toEqual(['one', 'two']);
    expect(waiting()).toEqual([]);
  });
});

describe('Stop from one client', () => {
  it('drops its own waiting messages and leaves the other\'s queued, unsent', async () => {
    const { queue, turns, waiting } = session();
    opening(queue);
    queue.queue(say('mine', laptop));
    queue.queue(say('theirs', desktop));

    queue.stopQueued(laptop);
    turns[0].fail(new PlannerTurnStoppedError());
    await flushMicrotasks();

    expect(waiting()).toEqual([['theirs', 'desktop']]);
    expect(turns).toHaveLength(1);
  });

  it('answers the other client\'s plain send now, which stays queued', async () => {
    const { queue, turns, waiting, plan } = session();
    opening(queue);
    const theirs = queue.enqueue(say('theirs', desktop));

    queue.stopQueued(laptop);

    await expect(theirs).resolves.toBe(plan);
    turns[0].fail(new PlannerTurnStoppedError());
    await flushMicrotasks();
    expect(waiting()).toEqual([['theirs', 'desktop']]);
  });

  it('sends what it left once the next turn is over, not with that turn', async () => {
    const { queue, turns, waiting } = session();
    opening(queue);
    queue.queue(say('theirs', desktop));
    queue.stopQueued(laptop);
    turns[0].fail(new PlannerTurnStoppedError());
    await flushMicrotasks();

    void queue.enqueue(say('instead do this', laptop));
    expect(turns[1].prompt.text).toBe('instead do this');
    expect(waiting()).toEqual([['theirs', 'desktop']]);

    turns[1].land();
    await flushMicrotasks();
    expect(turns[2].prompt.text).toBe('theirs');
    expect(waiting()).toEqual([]);
  });

  it('from a caller that names no client leaves named clients\' messages too', async () => {
    const { queue, waiting } = session();
    opening(queue);
    queue.queue(say('theirs', desktop));
    const unnamed = queue.enqueue({ source: 'user', text: 'unnamed' });

    queue.stopQueued();

    await expect(unnamed).rejects.toThrow(PlannerTurnStoppedError);
    expect(waiting()).toEqual([['theirs', 'desktop']]);
  });

  it('on a planner paused on its context leaves the other\'s message queued', () => {
    const { queue, plan, waiting } = session({
      pendingTurns: [
        { id: 'p', source: 'user', text: 'the paused turn', timestamp: 't', sender: desktop },
        { id: 'q', source: 'user', text: 'sent meanwhile', timestamp: 't', sender: desktop },
      ],
      plannerContextPause: { model: 'm', reason: 'full', done: [], at: 't', inputs: ['p'] },
    });

    queue.stopQueued(laptop);

    expect(plan.plannerContextPause).toBeUndefined();
    expect(waiting()).toEqual([['sent meanwhile', 'desktop']]);
  });
});

describe('a queue read back from a file', () => {
  it('reads one saved before messages had senders as plain waiting inputs', () => {
    const { queue } = session({ pendingTurns: [{ id: 'old', source: 'user', text: 'from before', timestamp: 't' }] });
    queue.restoreResend();
    expect(queue.waitingMessages()).toEqual([]);
  });

  it('keeps what was queued, unsent until someone speaks', async () => {
    const { queue, turns, waiting } = session({ pendingTurns: [{ id: 'q', source: 'user', text: 'queued', timestamp: 't', queued: true, sender: desktop }] });
    queue.restoreResend();
    queue.pump();
    await flushMicrotasks();

    expect(turns).toHaveLength(0);
    expect(waiting()).toEqual([['queued', 'desktop']]);
  });
});
