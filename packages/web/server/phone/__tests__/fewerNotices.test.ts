import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { E2eStore, saveSession, type Escalation, type EscalationKind, type LegacyPlanState, type SessionMessage } from '@ordewell/core';
import { removeDir } from '@ordewell/core/testing';
import { PhoneNotices } from '../phoneNotices';
import { Phones } from '../phones';
import type { NoticeAnswer, NoticeToSend } from '../sendNotice';
import { NoticePhone } from './testPush';

/*
 * A phone rings only when work waits for its person or the run has ended, and
 * then keeps quiet for 15 minutes without losing a question (ADR-0088, "What
 * is told" and "One notice, then quiet").
 */

const S = 1_000;
const MIN = 60 * S;
const HOUR = 60 * MIN;
const AT_ONCE = ['input', 'checkpoint', 'planner', 'approval', 'usage-limit'] as const;
const HELD_BACK = ['failed', 'out-of-rounds', 'blocked-run', 'conflict', 'landing-failed', 'files-changed', 'by-hand', 'merge-gate'] as const;
const NO_ANSWER: NoticeAnswer = { kind: 'failed', trouble: 'no-answer', why: 'it did not answer' };

let dir: string;
let store: E2eStore;
let phones: Phones;
let notices: PhoneNotices;
let sent: NoticeToSend[];
let answers: NoticeAnswer[];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: Date.parse('2026-06-01T12:00:00Z') });
  dir = mkdtempSync(join(tmpdir(), 'ordewell-fewer-'));
  store = new E2eStore(join(dir, 'e2e'));
  phones = new Phones({ relay: 'wss://relay.example', store });
  sent = [];
  answers = [];
  notices = daemon();
});
afterEach(async () => {
  notices.stop();
  vi.useRealTimers();
  await removeDir(dir);
});

const daemon = (over: Partial<ConstructorParameters<typeof PhoneNotices>[0]> = {}): PhoneNotices => new PhoneNotices({
  phones, store, log: () => undefined, random: () => 0, holder: () => null,
  send: async (notice) => { sent.push(notice); return answers.shift() ?? { kind: 'told' }; }, ...over,
});

const wait = (id: string, kind: EscalationKind = 'checkpoint'): Escalation => ({
  id, kind, task: { id: `t-${id}`, ref: `#${id}`, title: `Task ${id}` }, reason: 'the question itself', options: [],
  guide: { why: 'It asks you a question.', brief: true, recommended: { option: null, reason: '' }, effects: {}, afterwards: { byItself: true, text: '' } },
});

class Open {
  plannerAtWork = false;
  supervisorActs = false;
  /** Tasks are at work, or can start. */
  works = false;
  constructor(readonly id = 's1', public currentGoal = 'Add push', public waits: Escalation[] = [], public to = notices, readonly workspace = '/work') {
    to.opened(id, workspace, this);
  }
  get waitsForPerson() { return !this.works && !this.plannerAtWork; }
  escalations() { return this.waits; }
  say(message: SessionMessage) { this.to.said(this.id, message); }
  now(...waits: Escalation[]) { this.waits = waits; this.say({ type: 'status_update', tasks: [], escalations: waits }); }
  starts() { this.works = true; this.say({ type: 'task_started', taskId: 't', order: 1, title: 'T', runner: 'codex' }); }
  ends() { this.works = false; this.say({ type: 'run_concluded', summary: { total: 1, completed: 1, failed: 0, blocked: 0, skipped: 0 } }); }
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const bodies = () => sent.map(({ words }) => words.body);
const ENDED = 'The run ended.';
const asks = (id: string) => `#${id} Task ${id}: It asks you a question.`;

describe('while the rest of the plan works', () => {
  it.each(AT_ONCE)('%s is told at once', async (kind) => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    session.starts();
    session.now(wait('1', kind));
    await pass(10 * S);
    expect(sent).toHaveLength(1);
  });

  it.each(HELD_BACK)('%s is told once the run cannot go on, and not before', async (kind) => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    session.starts();
    session.now(wait('1', kind));
    await pass(5 * HOUR);
    expect(sent).toEqual([]);
    session.works = false;
    await pass(30 * S);
    expect(sent).toHaveLength(1);
    await pass(5 * HOUR);
    expect(sent).toHaveLength(1);
  });

  it.each(HELD_BACK)('nobody hears of %s that was solved before that', async (kind) => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    session.starts();
    session.now(wait('1', kind));
    await pass(HOUR);
    session.now();
    session.works = false;
    await pass(HOUR);
    expect(sent).toEqual([]);
  });

  it('a failure is not told while the planner is on it, for however long', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    session.supervisorActs = session.plannerAtWork = true;
    session.now(wait('1', 'failed'));
    await pass(2 * HOUR);
    expect(sent).toEqual([]);
    session.plannerAtWork = false;
    await pass(30 * S);
    expect(bodies()).toEqual(['#1 Task 1: It failed.']);
  });

  it('a moment between two pieces of work is not the run at a stand', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    session.starts();
    session.now(wait('1', 'failed'));
    for (let i = 0; i < 60; i++) { session.works = false; await pass(4 * S); session.works = true; await pass(26 * S); }
    expect(sent).toEqual([]);
  });

  it('a failure waits for a request that is still its planner\'s, and neither holds the other up', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    session.supervisorActs = true;
    session.now(wait('1', 'failed'), wait('2', 'approval'));
    await pass(4 * MIN);
    expect(sent).toEqual([]);
    await pass(90 * S);
    expect(bodies()).toEqual(['2 things wait for you: #1 Task 1, #2 Task 2']);
  });
});

describe('the end of a run', () => {
  it('is one notice, and none between the pieces the planner starts itself', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    session.supervisorActs = true;
    for (let piece = 0; piece < 6; piece++) {
      session.starts();
      await pass(20 * MIN);
      session.plannerAtWork = true;
      session.ends();
      // Longer than the ten minutes it was once given.
      await pass(25 * MIN);
      session.plannerAtWork = false;
    }
    await pass(HOUR);
    expect(bodies()).toEqual([ENDED]);
  });

  it('says what still waits, once, with what was there before it was opened', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open('s1', 'Add push', [wait('old', 'failed')]);
    session.starts();
    session.now(wait('old', 'failed'), wait('2', 'conflict'));
    await pass(HOUR);
    session.ends();
    await pass(HOUR);
    expect(bodies()).toEqual(['2 things wait for you: #old Task old, #2 Task 2']);
  });

  it('says what still waits also when each was told while the rest worked', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    session.starts();
    session.now(wait('1', 'usage-limit'));
    await pass(3 * HOUR);
    session.ends();
    await pass(HOUR);
    expect(bodies()).toEqual([asks('1'), asks('1')]);
  });

  it('is told of a later run that leaves what the phone heard of before', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open('s1', 'Add push', [wait('old', 'failed')]);
    for (let run = 0; run < 2; run++) {
      session.starts();
      await pass(2 * HOUR);
      session.ends();
      await pass(HOUR);
    }
    expect(bodies()).toEqual(['#old Task old: It failed.', '#old Task old: It failed.']);
  });

  it('adds nothing to the notice that the run is at a stand', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    session.starts();
    session.works = false;
    session.now(wait('1', 'failed'));
    await pass(MIN);
    session.ends();
    await pass(HOUR);
    expect(bodies()).toEqual(['#1 Task 1: It failed.']);
  });

  it('is not told once what waited then was answered', async () => {
    new NoticePhone(store, 'mine');
    answers = [NO_ANSWER];
    const session = new Open();
    session.starts();
    session.now(wait('1', 'failed'));
    session.ends();
    await pass(20 * S);
    session.now();
    await pass(HOUR);
    expect(sent).toHaveLength(1);
  });
});

describe('one notice for each session', () => {
  it('the next of a session takes the place of its last and still names what that one did', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    session.now(wait('1'));
    await pass(10 * S);
    session.now(wait('1'), wait('2'));
    await pass(16 * MIN);
    expect(bodies()).toEqual([asks('1'), '2 things wait for you: #1 Task 1, #2 Task 2']);
    expect(sent[1].about).toEqual(sent[0].about);
  });

  it('two sessions at once ring once each, open their own, and keep quiet apart', async () => {
    new NoticePhone(store, 'mine');
    const [a, b] = [new Open('a', 'Add push'), new Open('b', 'Tidy the docs')];
    a.now(wait('1'));
    b.now(wait('2'));
    await pass(20 * S);
    expect(sent.map(({ words, workspace }) => [words.session, words.title, words.body, workspace])).toEqual([
      ['a', 'Add push', asks('1'), '/work'], ['b', 'Tidy the docs', asks('2'), '/work'],
    ]);
    expect(sent[0].about).not.toEqual(sent[1].about);
    notices.phoneOpened('a');
    a.now(wait('3'));
    b.now(wait('4'));
    await pass(MIN);
    expect(sent.map(({ words }) => words.session)).toEqual(['a', 'b', 'a']);
    await pass(15 * MIN);
    expect(sent.map(({ words }) => words.session)).toEqual(['a', 'b', 'a', 'b']);
  });
});

describe('the quiet after a notice', () => {
  it('holds a question for 15 minutes from the notice, then tells it', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    session.starts();
    session.ends();
    await pass(MIN);
    expect(bodies()).toEqual([ENDED]);
    session.now(wait('1', 'planner'));
    await pass(13 * MIN);
    expect(sent).toHaveLength(1);
    await pass(90 * S);
    expect(bodies()).toEqual([ENDED, asks('1')]);
  });

  it('tells together what still waits then, and forgets what was answered', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    session.now(wait('1'));
    await pass(10 * S);
    for (let id = 2; id < 12; id++) { session.now(wait(`${id}`), wait(`${id + 1}`)); await pass(MIN); }
    expect(sent).toHaveLength(1);
    await pass(10 * MIN);
    expect(bodies().slice(1)).toEqual(['2 things wait for you: #11 Task 11, #12 Task 12']);
    session.now(wait('20'));
    await pass(MIN);
    session.now();
    await pass(HOUR);
    expect(sent).toHaveLength(2);
  });

  it('is over once the session is opened on the phone', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    session.now(wait('1'));
    await pass(MIN);
    notices.phoneOpened('s1');
    session.now(wait('2'));
    await pass(10 * S);
    expect(bodies()).toEqual([asks('1'), asks('2')]);
  });

  it('is not over for a phone that opened it before', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    notices.phoneOpened('s1');
    await pass(S);
    session.now(wait('1'));
    await pass(MIN);
    session.now(wait('2'));
    await pass(MIN);
    expect(sent).toHaveLength(1);
  });

  it('is over once somebody was at the computer, two minutes after they left', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    session.now(wait('1'));
    await pass(MIN);
    phones.noteActive();
    session.now(wait('2'));
    await pass(110 * S);
    expect(sent).toHaveLength(1);
    await pass(30 * S);
    expect(bodies()).toEqual([asks('1'), asks('2')]);
  });

  it('gives silence for a supervisor at Act for days, through tens of small wakes in an hour', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    session.supervisorActs = true;
    session.starts();
    for (let wake = 0; wake < 40 * 48; wake++) {
      session.now(wait(`${wake}`, 'failed'));
      session.plannerAtWork = true;
      await pass(45 * S);
      session.now();
      session.plannerAtWork = false;
      await pass(45 * S);
    }
    expect(sent).toEqual([]);
    session.now(wait('q', 'approval'));
    await pass(6 * MIN);
    expect(bodies()).toEqual([asks('q')]);
  });

  it('does not begin with a notice that did not arrive', async () => {
    new NoticePhone(store, 'mine');
    answers = [NO_ANSWER];
    new Open().now(wait('1'));
    await pass(2 * MIN);
    expect(bodies()).toEqual([asks('1'), asks('1')]);
  });

  it('loses no question to a clock that is put back', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    session.now(wait('1'));
    await pass(10 * S);
    session.now(wait('2'));
    vi.setSystemTime(Date.now() - 24 * HOUR);
    await pass(16 * MIN);
    expect(bodies()).toEqual([asks('1'), asks('2')]);
  });
});

describe('several phones', () => {
  it('are each quiet after what they were told themselves', async () => {
    const [one, two] = [new NoticePhone(store, 'one'), new NoticePhone(store, 'two')];
    answers = [{ kind: 'told' }, NO_ANSWER];
    const session = new Open();
    session.now(wait('1'));
    await pass(30 * S);
    session.now(wait('2'));
    await pass(2 * MIN);
    const to = (id: string) => sent.filter(({ phone }) => phone.id === id).map(({ words }) => words.body);
    expect(to(one.id)).toEqual([asks('1')]);
    expect(to(two.id)).toEqual([asks('1'), asks('2')]);
    await pass(14 * MIN);
    expect(to(one.id)).toEqual([asks('1'), asks('2')]);
    expect(to(two.id)).toHaveLength(2);
  });
});

describe('a phone without a connection', () => {
  it('finds one notice of the session when it is back, which names all that waits', async () => {
    const phone = new NoticePhone(store, 'mine');
    // Apple takes them and keeps the last of each id for a day.
    const session = new Open();
    session.now(wait('1'));
    await pass(20 * MIN);
    session.now(wait('1'), wait('2'));
    await pass(20 * MIN);
    const kept = new Map(sent.map((notice) => [`${notice.phone.id} ${notice.about.session} ${notice.about.wait}`, notice.words.body]));
    expect([...kept.values()]).toEqual(['2 things wait for you: #1 Task 1, #2 Task 2']);
    expect(sent.every((notice) => notice.phone.id === phone.id)).toBe(true);
  });

  it('is told once this computer reaches the relay again, however long that took', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    session.now(wait('1'));
    await pass(10 * S);
    answers = Array.from({ length: 8 }, () => NO_ANSWER);
    session.now(wait('1'), wait('2'));
    await pass(8 * HOUR);
    expect(answers).toEqual([]);
    expect(bodies().at(-1)).toBe('2 things wait for you: #1 Task 1, #2 Task 2');
    expect(sent).toHaveLength(10);
  });
});

describe('a daemon started again in the 15 minutes', () => {
  /** A saved session, or `sessionFileOf` finds none. */
  function saved(): string {
    const workspace = join(dir, 'work');
    mkdirSync(join(workspace, '.git'), { recursive: true });
    saveSession({ status: 'approved', runners: ['claude-code'], generatedAt: '2026-06-01T10:00:00.000Z', tasks: [] } as unknown as LegacyPlanState, 'Add push', workspace, 's1');
    return workspace;
  }

  async function askedInTheQuiet(workspace = '/work') {
    new NoticePhone(store, 'mine');
    const session = new Open('s1', 'Add push', [], notices, workspace);
    session.now(wait('1'));
    await pass(10 * S);
    session.now(wait('1'), wait('2'));
    await pass(MIN);
    expect(sent).toHaveLength(1);
    notices.stop();
    notices.closed('s1');
  }

  it('is as quiet, and tells the question it finds there, though the session was opened with it', async () => {
    await askedInTheQuiet();
    notices = daemon();
    await pass(MIN);
    new Open('s1', 'Add push', [wait('1'), wait('2')]);
    await pass(11 * MIN);
    expect(sent).toHaveLength(1);
    await pass(3 * MIN);
    expect(bodies().slice(1)).toEqual(['2 things wait for you: #1 Task 1, #2 Task 2']);
    await pass(HOUR);
    expect(sent).toHaveLength(2);
  });

  it('knows the question again where its task now waits in other words', async () => {
    await askedInTheQuiet();
    notices = daemon();
    new Open('s1', 'Add push', [{ ...wait('2', 'input'), id: 'input:2:after' }]);
    await pass(16 * MIN);
    expect(bodies().slice(1)).toEqual([asks('2')]);
  });

  it('keeps quiet for what is new since', async () => {
    new NoticePhone(store, 'mine');
    new Open().now(wait('1'));
    await pass(MIN);
    notices.stop();
    notices = daemon();
    const session = new Open('s1', 'Add push', [wait('1')]);
    session.now(wait('1'), wait('2'));
    await pass(12 * MIN);
    expect(sent).toHaveLength(1);
    await pass(3 * MIN);
    expect(sent).toHaveLength(2);
  });

  it('tells it though nobody opens the session again', async () => {
    const workspace = saved();
    await askedInTheQuiet(workspace);
    notices = daemon();
    await pass(12 * MIN);
    expect(sent).toHaveLength(1);
    await pass(3 * MIN);
    expect(sent.slice(1)).toMatchObject([{ workspace, about: sent[0].about, words: { title: 'Add push', body: '2 things wait for you: #1 Task 1, #2 Task 2', session: 's1' } }]);
    await pass(HOUR);
    expect(sent).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('and again, when that one did not arrive', async () => {
    await askedInTheQuiet(saved());
    answers = [NO_ANSWER];
    notices = daemon();
    await pass(20 * MIN);
    expect(sent).toHaveLength(3);
  });

  it('leaves it to whoever holds the session now, and says nothing of one that is gone', async () => {
    const workspace = saved();
    await askedInTheQuiet(workspace);
    notices = daemon({ holder: () => ({}) });
    await pass(HOUR);
    expect(sent).toHaveLength(1);
    notices.stop();
    rmSync(join(workspace, '.ordewell'), { recursive: true });
    notices = daemon();
    await pass(HOUR);
    expect(sent).toHaveLength(1);
  });

  it('says nothing of a session that was closed, but for one that takes its place at once', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open('s1', 'Add push', [], notices, saved());
    session.now(wait('1'));
    await pass(10 * S);
    session.now(wait('2'));
    await pass(MIN);
    notices.closed('s1');
    new Open('s1', 'Add push', [wait('2')]);
    await pass(15 * MIN);
    expect(bodies()).toEqual([asks('1'), asks('2')]);
    notices.said('s1', { type: 'status_update', tasks: [], escalations: [] });
    new Open('s1', 'Add push', []).now(wait('3'));
    await pass(MIN);
    notices.closed('s1');
    notices.stop();
    notices = daemon();
    await pass(HOUR);
    expect(sent).toHaveLength(2);
  });

  it.each(['', '{', '{"v":1,"sessions":{"s1":{"workspace":"/work","phones":{"x":null}},"s2":null}}'])('starts afresh over a file that is damaged (%j)', async (text) => {
    await askedInTheQuiet();
    writeFileSync(join(store.dir, 'rang.json'), text);
    notices = daemon();
    new Open('s1', 'Add push', [wait('1')]).now(wait('1'), wait('3'));
    await pass(10 * S);
    expect(bodies().slice(1)).toEqual([asks('3')]);
  });

  it('tells one thing once though two daemons are there to', async () => {
    await askedInTheQuiet(saved());
    const slow = async (notice: NoticeToSend): Promise<NoticeAnswer> => { sent.push(notice); await new Promise((resolve) => { setTimeout(resolve, 20 * S); }); return { kind: 'told' }; };
    notices = daemon({ send: slow });
    const other = daemon({ send: slow });
    await pass(HOUR);
    other.stop();
    expect(sent).toHaveLength(2);
  });

  it('does not take a run turned away later for the one it told of', async () => {
    new NoticePhone(store, 'mine');
    const turnedAway: Escalation = { ...wait('x', 'blocked-run'), id: 'blocked-run:1', task: undefined };
    new Open().now(turnedAway);
    await pass(MIN);
    notices.stop();
    notices = daemon();
    const session = new Open();
    await pass(2 * HOUR);
    // Its number begins again with each session object.
    session.now(turnedAway);
    await pass(MIN);
    expect(sent).toHaveLength(2);
  });

  it('knows a request that was still its planner\'s', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    session.supervisorActs = true;
    session.now(wait('1'));
    await pass(10 * S);
    session.now(wait('2', 'approval'));
    await pass(4 * MIN);
    notices.stop();
    notices = daemon();
    new Open('s1', 'Add push', [wait('2', 'approval')]);
    await pass(16 * MIN);
    expect(bodies().slice(1)).toEqual([asks('2')]);
  });

  it.each([
    ['a run ends', (session: Open) => { session.starts(); session.ends(); }],
    ['a run is at a stand', (session: Open) => { session.starts(); session.now(wait('1', 'failed')); session.works = false; }],
    ['something waits', (session: Open) => { session.now(wait('1')); }],
  ])('stays to tell it when %s and nobody is there', async (_what, does) => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    does(session);
    for (let i = 0; i < 60 && sent.length === 0; i++) { expect(notices.holdsBack()).toBe(true); await pass(S); }
    expect(sent).toHaveLength(1);
    await pass(S);
    expect(notices.holdsBack()).toBe(false);
  });

  it('does not stay for ever for a phone it cannot tell, nor at all with none that asked', async () => {
    const session = new Open();
    session.now(wait('1'));
    expect(notices.holdsBack()).toBe(false);
    new NoticePhone(store, 'mine');
    answers = Array.from({ length: 20 }, () => NO_ANSWER);
    expect(notices.holdsBack()).toBe(true);
    await pass(20 * MIN);
    expect(notices.holdsBack()).toBe(false);
  });

  it('is not let go for being idle while it holds a question back', async () => {
    new NoticePhone(store, 'mine');
    const session = new Open();
    expect(notices.holdsBack()).toBe(false);
    session.now(wait('1'));
    await pass(10 * S);
    expect(notices.holdsBack()).toBe(false);
    session.now(wait('2'));
    await pass(MIN);
    expect(notices.holdsBack()).toBe(true);
    await pass(15 * MIN);
    expect(sent).toHaveLength(2);
    expect(notices.holdsBack()).toBe(false);
  });
});
