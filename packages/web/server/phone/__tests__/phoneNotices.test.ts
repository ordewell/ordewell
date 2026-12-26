import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { E2eStore, type Escalation, type EscalationKind, type SessionMessage } from '@ordewell/core';
import { removeDir } from '@ordewell/core/testing';
import { PhoneNotices } from '../phoneNotices';
import { Phones } from '../phones';
import type { NoticeAnswer, NoticeToSend } from '../sendNotice';
import { NoticePhone } from './testPush';

/* When a phone is told of a session, and when it is not (ADR-0088, "What is told" to "After an answer"). */

const S = 1_000;
const MIN = 60 * S;
const HOUR = 60 * MIN;

let dir: string;
let store: E2eStore;
let phones: Phones;
let notices: PhoneNotices;
let sent: NoticeToSend[];
let answers: NoticeAnswer[];
let log: ReturnType<typeof vi.fn<(line: string) => void>>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: Date.parse('2026-06-01T12:00:00Z') });
  dir = mkdtempSync(join(tmpdir(), 'ordewell-notices-'));
  store = new E2eStore(join(dir, 'e2e'));
  phones = new Phones({ relay: 'wss://relay.example', store });
  sent = [];
  answers = [];
  log = vi.fn<(line: string) => void>();
  notices = made();
});
afterEach(async () => {
  notices.stop();
  vi.useRealTimers();
  await removeDir(dir);
});

function made(over: Partial<ConstructorParameters<typeof PhoneNotices>[0]> = {}): PhoneNotices {
  return new PhoneNotices({
    phones, store, log, random: () => 0,
    send: async (notice) => { sent.push(notice); return answers.shift() ?? { kind: 'told' }; },
    ...over,
  });
}

const wait = (id: string, kind: EscalationKind = 'checkpoint', over: Partial<Escalation> = {}): Escalation => ({
  id, kind, task: { id: `t-${id}`, ref: `#${id}`, title: `Task ${id}` }, reason: 'the question itself', options: [],
  guide: { why: 'It asks you a question.', brief: true, recommended: { option: null, reason: '' }, effects: {}, afterwards: { byItself: true, text: '' } }, ...over,
});

/** A session as the pool hands it over. */
class Open {
  waits: Escalation[];
  plannerAtWork = false;
  supervisorActs = false;
  constructor(readonly id = 's1', public currentGoal = 'Add push', waits: Escalation[] = [], readonly to = notices) {
    this.waits = waits;
    to.opened(id, '/work', this);
  }
  escalations() { return this.waits; }
  say(message: SessionMessage) { this.to.said(this.id, message); }
  now(...waits: Escalation[]) { this.waits = waits; this.say({ type: 'status_update', tasks: [], escalations: waits }); }
  works(on: boolean) { this.say({ type: 'status_update', tasks: [], activity: { starting: false, running: false, scheduled: on, resumable: false, advancesOnItsOwn: on } }); }
  starts() { this.say({ type: 'task_started', taskId: 't', order: 1, title: 'T', runner: 'codex' }); }
  ends() { this.say({ type: 'run_concluded', summary: { total: 1, completed: 1, failed: 0, blocked: 0, skipped: 0 } }); }
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const bodies = () => sent.map(({ words }) => words.body);

describe('what is told', () => {
  it('is a wait that has stood for five seconds, once', async () => {
    const phone = new NoticePhone(store, 'mine');
    const session = new Open();
    session.now(wait('1'));
    await pass(4 * S);
    expect(sent).toEqual([]);
    await pass(2 * S);
    expect(sent).toMatchObject([{ phone: { id: phone.id, push: phone.credential }, workspace: '/work', about: { session: 's1', wait: '1' }, words: { kind: 'needs-you', title: 'Add push', body: '#1 Task 1: It asks you a question.', session: 's1' } }]);
    // However often it is said again, and in whatever words.
    for (let i = 0; i < 20; i++) { session.now(wait('1', 'checkpoint', { reason: `again ${i}` })); await pass(MIN); }
    expect(sent).toHaveLength(1);
  });

  it.each(['input', 'checkpoint', 'planner', 'approval', 'merge-gate', 'by-hand', 'usage-limit', 'failed', 'out-of-rounds', 'blocked-run', 'conflict', 'landing-failed', 'files-changed'] as const)('includes %s', async (kind) => {
    new NoticePhone(store, 'mine');
    new Open().now(wait('1', kind));
    await pass(10 * S);
    expect(sent).toHaveLength(1);
  });

  it.each(['on-hold', 'unapproved', 'no-prompt', 'merge-all'] as const)('leaves out %s', async (kind) => {
    new NoticePhone(store, 'mine');
    new Open().now(wait('1', kind));
    await pass(10 * MIN);
    expect(sent).toEqual([]);
  });

  it('is every phone that asked, and no other', async () => {
    const [one, two] = [new NoticePhone(store, 'one'), new NoticePhone(store, 'two')];
    new NoticePhone(store, 'quiet', { asks: false });
    new Open().now(wait('1'));
    await pass(10 * S);
    expect(sent.map(({ phone }) => phone.id).sort()).toEqual([one.id, two.id].sort());
  });

  it('is what is new since the session was opened', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open('s1', 'Add push', [wait('old')]);
    session.now(wait('old'), wait('new'));
    await pass(10 * MIN);
    expect(bodies()).toEqual(['#new Task new: It asks you a question.']);
  });

  it('is a failure once the planner leaves it to the person', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open('s1', 'Add push', [wait('1', 'failed', { withPlanner: true })]);
    session.now(wait('1', 'failed', { withPlanner: true }));
    await pass(10 * MIN);
    expect(sent).toEqual([]);
    session.now(wait('1', 'failed'));
    await pass(10 * S);
    expect(bodies()).toEqual(['#1 Task 1: It failed.']);
    session.now(wait('1', 'failed', { withPlanner: true }));
    session.now(wait('1', 'failed'));
    await pass(10 * S);
    expect(sent).toHaveLength(1);
  });

  it.each(['failed', 'out-of-rounds', 'conflict', 'landing-failed', 'files-changed', 'input'] as const)('is %s at Act only once the planner is done with what it is at', async (kind) => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    session.supervisorActs = true;
    session.plannerAtWork = true;
    session.now(wait('1', kind));
    await pass(5 * MIN);
    expect(sent).toEqual([]);
    session.plannerAtWork = false;
    await pass(10 * S);
    expect(sent).toHaveLength(1);
  });

  it('is a failure at Act after ten minutes whatever the planner is at, and below Act at once', async () => {
    new NoticePhone(store, 'mine');
    const [act, below] = [new Open('s1', 'Act'), new Open('s2', 'Below')];
    act.supervisorActs = act.plannerAtWork = below.plannerAtWork = true;
    act.now(wait('1', 'failed'));
    below.now(wait('2', 'failed'));
    await pass(10 * S);
    expect(sent.map(({ words }) => words.title)).toEqual(['Below']);
    await pass(10 * MIN);
    expect(sent.map(({ words }) => words.title)).toEqual(['Below', 'Act']);
  });

  it('is what a runner asks at Act once the planner had half its time for it', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    session.supervisorActs = true;
    session.now(wait('1', 'approval'));
    await pass(4 * MIN + 50 * S);
    expect(sent).toEqual([]);
    await pass(20 * S);
    expect(sent).toHaveLength(1);
  });

  it('is one notice for what comes at once', async () => {
    new NoticePhone(store, 'mine');
    const [a, b] = [new Open('s1', 'Add push'), new Open('s2', 'Tidy the docs')];
    a.now(wait('1'), wait('2', 'failed'));
    await pass(6 * S);
    expect(bodies()).toEqual(['2 things wait for you: #1 Task 1, #2 Task 2']);
    a.now(wait('1'), wait('2', 'failed'), wait('3'));
    b.now(wait('4'));
    await pass(10 * S);
    expect(sent[1].words).toEqual({ kind: 'needs-you', title: '2 sessions', body: 'Add push: #3 Task 3: It asks you a question.\nTidy the docs: #4 Task 4: It asks you a question.' });
    expect(sent[1].workspace).toBeUndefined();
    await pass(HOUR);
    expect(sent).toHaveLength(2);
  });
});

describe('a run\'s end', () => {
  it('is told when nothing waits, under when the run started', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    session.starts();
    const started = Date.now();
    await pass(10 * MIN);
    session.ends();
    await pass(6 * S);
    expect(sent).toMatchObject([{ words: { kind: 'finished', body: 'The run ended.' }, about: { session: 's1', wait: `run-ended:${started}` } }]);
    await pass(2 * HOUR);
    expect(sent).toHaveLength(1);
  });

  it('says that its work waits to be merged', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    session.starts();
    session.now(wait('m', 'merge-all'));
    session.ends();
    await pass(10 * S);
    expect(bodies()).toEqual(['The run ended. Its work waits for you to merge it.']);
  });

  it('says so only while it does', async () => {
    new NoticePhone(store, 'one');
    const session = new Open();
    session.starts();
    session.now(wait('m', 'merge-all'));
    session.ends();
    await pass(10 * S);
    session.now();
    new NoticePhone(store, 'two');
    await pass(2 * MIN);
    expect(bodies()).toEqual(['The run ended. Its work waits for you to merge it.', 'The run ended.']);
  });

  it('is told of one that spawned no runner, and not once it goes on', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    session.works(true);
    session.works(false);
    session.ends();
    session.works(true);
    await pass(MIN);
    expect(sent).toEqual([]);
    session.works(false);
    session.ends();
    await pass(10 * S);
    expect(bodies()).toEqual(['The run ended.']);
  });

  it('is not told of a stopped one that is still winding down', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    session.works(true);
    session.say({ type: 'execution_stopped' });
    session.works(true);
    session.works(false);
    session.ends();
    await pass(HOUR);
    expect(sent).toEqual([]);
  });

  it('is never told under the name of the next goal', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    session.starts();
    session.plannerAtWork = true;
    session.ends();
    session.currentGoal = 'Another goal';
    await pass(HOUR);
    // A new goal ends the run before it, once it is the session's own.
    session.starts();
    session.currentGoal = 'A third';
    session.ends();
    await pass(HOUR);
    expect(sent).toEqual([]);
  });

  it('is not told beside what waits, nor once that is answered', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    session.starts();
    session.now(wait('1', 'failed'));
    session.ends();
    await pass(10 * S);
    session.now();
    await pass(HOUR);
    expect(bodies()).toEqual(['#1 Task 1: It failed.']);
  });

  it('waits for what the planner says of it, and gives way to its question', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    session.starts();
    session.ends();
    session.plannerAtWork = true;
    await pass(MIN);
    expect(sent).toEqual([]);
    session.plannerAtWork = false;
    session.now(wait('p', 'planner', { task: undefined }));
    await pass(10 * S);
    expect(sent.map(({ words }) => words.kind)).toEqual(['needs-you']);
  });

  it('is not held for ever by a planner that does not finish', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    session.starts();
    session.ends();
    session.plannerAtWork = true;
    await pass(11 * MIN);
    expect(bodies()).toEqual(['The run ended.']);
  });

  it.each([
    ['a person stopped', (session: Open) => { session.say({ type: 'execution_stopped' }); session.ends(); }],
    ['that goes on', (session: Open) => { session.ends(); session.starts(); }],
    ['stopped just after', (session: Open) => { session.ends(); session.say({ type: 'execution_stopped' }); }],
    ['that never started a task', (session: Open) => { session.say({ type: 'execution_stopped' }); session.ends(); }],
  ])('is not told of one %s', async (_what, does) => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    session.starts();
    does(session);
    await pass(HOUR);
    expect(sent).toEqual([]);
  });

  it('is news for an hour', async () => {
    const session = new Open();
    session.starts();
    session.ends();
    await pass(61 * MIN);
    new NoticePhone(store, 'mine');
    await pass(10 * MIN);
    expect(sent).toEqual([]);
  });
});

describe('silence', () => {
  it('for what was answered within a few seconds', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    session.now(wait('1'));
    await pass(4 * S);
    session.now();
    await pass(HOUR);
    expect(sent).toEqual([]);
  });

  it('for what was answered and never said so', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    session.now(wait('1'));
    session.waits = [];
    await pass(HOUR);
    expect(sent).toEqual([]);
  });

  it('while somebody is at the computer, and for two minutes after', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    session.now(wait('1'));
    for (let i = 0; i < 10; i++) { phones.noteActive(); await pass(30 * S); }
    expect(sent).toEqual([]);
    await pass(85 * S);
    expect(sent).toEqual([]);
    await pass(10 * S);
    expect(sent).toHaveLength(1);
  });

  it('for a run that ended while somebody was there', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    session.starts();
    phones.noteActive();
    session.ends();
    await pass(HOUR);
    expect(sent).toEqual([]);
  });

  it('not for a time that is still to come', async () => {
    new NoticePhone(store, 'mine');
    phones.noteActive();
    writeFileSync(join(store.dir, 'active.json'), JSON.stringify({ v: 1, at: '2031-01-01T00:00:00.000Z' }));
    new Open().now(wait('1'));
    await pass(10 * S);
    expect(sent).toHaveLength(1);
  });

  it('not for as long as a clock was put back', async () => {
    new NoticePhone(store, 'mine');
    answers = [{ kind: 'wait', ms: 2 * MIN }];
    const session = new Open();
    session.now(wait('1'));
    await pass(6 * S);
    vi.setSystemTime(Date.now() - 24 * HOUR);
    await pass(3 * HOUR);
    expect(sent).toHaveLength(2);
    session.now(wait('1'), wait('2'));
    vi.setSystemTime(Date.now() - 24 * HOUR);
    await pass(2 * MIN);
    expect(sent).toHaveLength(3);
  });

  it('for the first minute after the computer slept: its person may be opening it', async () => {
    new NoticePhone(store, 'mine');
    new Open().now(wait('1'));
    vi.setSystemTime(Date.now() + 8 * HOUR);
    await pass(50 * S);
    expect(sent).toEqual([]);
    await pass(30 * S);
    expect(sent).toHaveLength(1);
  });

  it('of a session that was closed', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    session.now(wait('1'));
    notices.closed('s1');
    await pass(HOUR);
    expect(sent).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('with no relay for the phones', async () => {
    new NoticePhone(store, 'mine');
    phones = new Phones({ relay: undefined, store });
    const off = made();
    new Open('s1', 'Add push', [], off).now(wait('1'));
    await pass(HOUR);
    off.stop();
    expect(sent).toEqual([]);
  });

  it('keeps no timer while nothing waits', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    expect(vi.getTimerCount()).toBe(0);
    session.now(wait('1'));
    await pass(10 * S);
    session.now();
    await pass(2 * MIN);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('after an answer', () => {
  it('is quiet for as long as the relay asks, then tells what still waits, joined', async () => {
    new NoticePhone(store, 'mine');
    answers = [{ kind: 'wait', ms: 10 * MIN }];
    const session = new Open();
    session.now(wait('1'), wait('2'));
    await pass(10 * S);
    session.now(wait('2'), wait('3'));
    await pass(9 * MIN);
    expect(sent).toHaveLength(1);
    await pass(2 * MIN);
    expect(bodies()[1]).toBe('2 things wait for you: #2 Task 2, #3 Task 3');
    await pass(HOUR);
    expect(sent).toHaveLength(2);
  });

  it('waits up to a quarter longer than asked', async () => {
    new NoticePhone(store, 'mine');
    answers = [{ kind: 'wait', ms: 8 * MIN }];
    const spread = made({ random: () => 0.999 });
    new Open('s1', 'Add push', [], spread).now(wait('1'));
    await pass(9 * MIN + 50 * S);
    expect(sent).toHaveLength(1);
    await pass(30 * S);
    spread.stop();
    expect(sent).toHaveLength(2);
  });

  it('lets another phone be told meanwhile', async () => {
    new NoticePhone(store, 'one');
    new NoticePhone(store, 'two');
    answers = [{ kind: 'wait', ms: HOUR }];
    const session = new Open();
    session.now(wait('1'));
    await pass(10 * S);
    session.now(wait('1'), wait('2'));
    await pass(10 * S);
    expect(sent.map(({ phone }) => phone.name)).toEqual(['one', 'two', 'two']);
  });

  it('tries longer and longer apart with one that does not answer, and says so once', async () => {
    const phone = new NoticePhone(store, 'mine');
    answers = Array.from({ length: 12 }, () => ({ kind: 'failed', why: 'it did not answer' }));
    new Open().now(wait('1'));
    const at: number[] = [];
    for (let i = 0; i < 6 * 60 * 2; i++) { const before = sent.length; await pass(30 * S); if (sent.length > before) at.push(i / 2); }
    const gaps = at.slice(1).map((time, i) => time - at[i]);
    expect(gaps.map(Math.round)).toEqual([1, 2, 4, 8, 16, 32, 60, 60, 60, 60]);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toMatch(/did not answer/);
    expect(log.mock.calls[0][0]).not.toContain(phone.credential);
  });

  it('forgets a credential Apple or the relay no longer knows, and tells what still waits once there is another', async () => {
    const phone = new NoticePhone(store, 'mine');
    answers = [{ kind: 'gone' }];
    new Open().now(wait('1'));
    await pass(10 * S);
    expect(store.phones()[0]).not.toHaveProperty('push');
    await pass(HOUR);
    expect(sent).toHaveLength(1);
    store.setPush(phone.id, `${phone.credential}new`);
    await pass(2 * MIN);
    expect(sent[1]).toMatchObject({ phone: { push: `${phone.credential}new` }, words: { body: '#1 Task 1: It asks you a question.' } });
  });

  it('leaves a phone alone whose dead credential cannot be taken out', async () => {
    new NoticePhone(store, 'mine');
    vi.spyOn(store, 'dropPush').mockImplementation(() => { throw new Error('read-only'); });
    answers = Array.from({ length: 50 }, () => ({ kind: 'gone' }));
    new Open().now(wait('1'));
    await pass(10 * MIN);
    expect(sent.length).toBeLessThan(6);
  });

  it('replaces a notice whose answer was lost, whatever waits by then', async () => {
    new NoticePhone(store, 'mine');
    answers = [{ kind: 'failed', why: 'it did not answer' }];
    const session = new Open();
    session.now(wait('1'), wait('2'));
    await pass(10 * S);
    session.now(wait('2'));
    await pass(2 * MIN);
    session.now(wait('2'), wait('3'));
    await pass(10 * S);
    expect(sent.map(({ about }) => about.wait)).toEqual(['1', '1', '3']);
  });

  it('keeps the credential the phone handed over while the old one was refused', async () => {
    const phone = new NoticePhone(store, 'mine');
    const slow = made({ send: async (notice) => { sent.push(notice); store.setPush(phone.id, `${phone.credential}new`); return { kind: 'gone' }; } });
    new Open('s1', 'Add push', [], slow).now(wait('1'));
    await pass(6 * S);
    slow.stop();
    expect(store.phones()[0].push).toBe(`${phone.credential}new`);
  });

  it('says nothing more to a phone that was removed', async () => {
    const phone = new NoticePhone(store, 'mine');
    const session = new Open();
    session.now(wait('1'));
    await pass(3 * S);
    phones.remove(phone.id);
    session.now(wait('1'), wait('2'));
    await pass(HOUR);
    expect(sent).toEqual([]);
  });

  it('sends a phone one at a time', async () => {
    new NoticePhone(store, 'mine');
    let done: (() => void) | undefined;
    const slow = made({ send: (notice) => { sent.push(notice); return new Promise((resolve) => { done = () => resolve({ kind: 'told' }); }); } });
    const session = new Open('s1', 'Add push', [], slow);
    session.now(wait('1'));
    await pass(6 * S);
    session.now(wait('1'), wait('2'));
    await pass(MIN);
    expect(sent).toHaveLength(1);
    done?.();
    await pass(6 * S);
    slow.stop();
    expect(bodies()[1]).toBe('#2 Task 2: It asks you a question.');
  });
});

describe('a run is never held up', () => {
  it('by a list of phones that cannot be read', async () => {
    new NoticePhone(store, 'mine');
    writeFileSync(join(store.dir, 'devices.json'), '{');
    const session = new Open();
    expect(() => session.now(wait('1'))).not.toThrow();
    await pass(HOUR);
    expect(sent).toEqual([]);
  });

  it('by a session that throws, nor by a notice that cannot be made', async () => {
    new NoticePhone(store, 'mine');
    const broken = made({ send: () => { throw new Error('no'); } });
    const session = new Open('s1', 'Add push', [], broken);
    session.now(wait('1'));
    await pass(10 * S);
    session.escalations = () => { throw new Error('no'); };
    await pass(MIN);
    broken.stop();
    expect(log).toHaveBeenCalled();
  });
});
