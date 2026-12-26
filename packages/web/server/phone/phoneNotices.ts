import {
  OFFICIAL_PUSH_URL, onPerson, type E2eStore, type Escalation, type EscalationKind, type PairedPhone, type Session, type SessionMessage,
} from '@ordewell/core';
import { isTold, noticeOf, type News } from './noticeWords';
import { NoticeTroubles, type NoticeTrouble } from './noticeTroubles';
import type { Phones } from './phones';
import { minutesWords } from './relayConnection';
import { sendNotice, type NoticeAnswer, type NoticeToSend } from './sendNotice';

/** What is answered within this is told to no phone. */
const STOOD_MS = 5_000;
/** How long nobody was at the computer before a phone is told. */
const QUIET_MS = 120_000;
/** How often what waits is looked at while a phone is still to hear of it. */
const LOOK_MS = 5_000;
/** The same while no phone is: one may ask for notices, or be paired, meanwhile. */
const IDLE_LOOK_MS = 60_000;
/** How long the end of a run is news. */
const END_NEWS_MS = 3_600_000;
/** The longest the end of a run waits for what the planner says of it, which may be a question. */
const PLANNER_MS = 600_000;
/** How long what a runner asks at Act is its planner's alone, as a question is in core (ADR-0053). */
const PLANNER_DECIDES_MS = 300_000;
/** At Act the planner is woken for these: they are a person's once it has left them. */
const PLANNER_FIRST: ReadonlySet<EscalationKind> = new Set<EscalationKind>(['failed', 'out-of-rounds', 'conflict', 'landing-failed', 'files-changed', 'input']);
/** A look this much later than it was to be: the computer slept. */
const SLEPT_MS = 30_000;
const FIRST_RETRY_MS = 60_000;
const LAST_RETRY_MS = 3_600_000;
/** Every wait is made up to this much longer, or all computers would return together. */
const SPREAD = 0.25;

const backoff = (failures: number): number => Math.min(FIRST_RETRY_MS * 2 ** Math.min(failures, 10), LAST_RETRY_MS);

type PhoneThatAsked = PairedPhone & { push: string };
type Watched = Pick<Session, 'currentGoal' | 'escalations' | 'plannerAtWork' | 'supervisorActs'>;

interface Following {
  workspace: string;
  session: Watched;
  /** What waited when the session was opened: whoever opened it saw it. */
  before: ReadonlySet<string>;
  /** Since when each thing a phone is told of has waited, by its id. */
  standing: Map<string, { since: number; wait: Escalation }>;
  /** When the run under way was first seen at work, and for what. */
  started?: { at: number; goal: string };
  /** It was stopped, and what it had at work is still winding down. */
  stopping?: boolean;
  ended?: { id: string; at: number; goal: string; settled: boolean; merge: boolean };
  /** The ids each phone was told of, by the phone's id. */
  told: Map<string, Set<string>>;
}

/** A phone that could not be told: until it is, `until` says when to try next. */
interface Rest {
  until: number;
  /** In a row without an answer that says how long to wait. */
  failures: number;
  /** What the endpoint did last, and all of it that is in the log already. */
  why: string;
  logged: ReadonlySet<string>;
}

interface Item {
  id: string;
  sessionId: string;
  of: Following;
  /** It has stood long enough. */
  due: boolean;
  news: News;
}

export interface PhoneNoticesDeps {
  phones: Pick<Phones, 'hasRelay' | 'lastActive'>;
  store: E2eStore;
  /** Where notices go: the official endpoint unless a test runs its own. */
  endpoint?: string;
  send?: typeof sendNotice;
  log?: (line: string) => void;
  random?: () => number;
}

/**
 * Tells the phones that asked for it when a session of this daemon needs a
 * person or its run ended (ADR-0088, "Push"). The pool says what its sessions
 * say; what waits is read from the session again before each notice, so one
 * that was answered is never told. All of it is in memory: a daemon started
 * again tells of what is new since. Nothing here is waited for by a run.
 */
export class PhoneNotices {
  private readonly following = new Map<string, Following>();
  private readonly rests = new Map<string, Rest>();
  private readonly troubles: NoticeTroubles;
  /** What a notice that may have arrived was about, by the phone it was for: the next one takes its place. */
  private readonly unanswered = new Map<string, NoticeToSend['about']>();
  private readonly sending = new Set<string>();
  private timer: NodeJS.Timeout | undefined;
  private looksAt = Infinity;
  private stopped = false;
  private faultSaid = false;
  private readonly phones: PhoneNoticesDeps['phones'];
  private readonly store: E2eStore;
  private readonly endpoint: string;
  private readonly send: typeof sendNotice;
  private readonly log: (line: string) => void;
  private readonly random: () => number;

  constructor({ phones, store, endpoint = OFFICIAL_PUSH_URL, send = sendNotice, log = (line) => console.error(`[web] ${line}`), random = Math.random }: PhoneNoticesDeps) {
    this.phones = phones;
    this.store = store;
    this.troubles = new NoticeTroubles(store.dir);
    this.endpoint = endpoint;
    this.send = send;
    this.log = log;
    this.random = random;
  }

  opened(sessionId: string, workspace: string, session: Watched): void {
    this.safely(() => {
      const before = new Set(onPerson(session.escalations()).map(({ id }) => id));
      this.following.set(sessionId, { workspace, session, before, standing: new Map(), told: new Map() });
    });
  }

  closed(sessionId: string): void {
    this.following.delete(sessionId);
    if (this.following.size === 0) this.rest();
  }

  said(sessionId: string, message: SessionMessage): void {
    const of = this.following.get(sessionId);
    if (!of || this.stopped) return;
    this.safely(() => {
      switch (message.type) {
        case 'status_update':
          if (message.escalations) this.note(of, message.escalations);
          if (message.activity) {
            const { starting, running, scheduled } = message.activity;
            if (!starting && !running && !scheduled) of.stopping = false;
            else if (!of.stopping) this.atWork(of);
          }
          break;
        case 'task_started':
          this.atWork(of);
          break;
        case 'execution_stopped':
          of.stopping = true;
          of.started = undefined;
          of.ended = undefined;
          break;
        case 'run_concluded':
          this.concluded(of);
          break;
      }
    });
  }

  stop(): void {
    this.stopped = true;
    this.rest();
  }

  private atWork(of: Following): void {
    of.stopping = false;
    of.started ??= { at: Date.now(), goal: of.session.currentGoal };
    of.ended = undefined;
  }

  /** The run ended by itself: a stopped one has no start left here. */
  private concluded(of: Following): void {
    const { started } = of;
    const now = Date.now();
    of.started = undefined;
    if (started === undefined || !this.quiet(now)) return;
    of.ended = { id: `run-ended:${started.at}`, at: now, goal: started.goal, settled: false, merge: false };
    this.lookIn(STOOD_MS);
  }

  /** Takes the list as it stands. */
  private note(of: Following, list: readonly Escalation[]): void {
    const now = Date.now();
    const waits = onPerson(list).filter(({ id, kind }) => isTold(kind) && !of.before.has(id));
    const fresh = waits.some(({ id }) => !of.standing.has(id));
    of.standing = new Map(waits.map((wait) => [wait.id, { since: Math.min(of.standing.get(wait.id)?.since ?? now, now), wait }]));
    if (fresh) this.lookIn(STOOD_MS);
  }

  /** Reads what waits afresh, and whether the end of the run is still one to tell. */
  private refresh(of: Following, now: number): void {
    const { ended } = of;
    if (of.standing.size === 0 && !ended) return;
    const list = of.session.escalations();
    this.note(of, list);
    if (!ended) return;
    // As for what waits: a clock put back must not keep it for as long as that.
    ended.at = Math.min(ended.at, now);
    ended.merge = list.some(({ kind }) => kind === 'merge-all');
    if (now - ended.at < STOOD_MS) return;
    // Somebody came back meanwhile and has seen it, or the session is about something else by now.
    if (!this.quiet(now) || of.session.currentGoal !== ended.goal) of.ended = undefined;
    else if (now - ended.at > END_NEWS_MS) {
      of.ended = undefined;
      this.missed(of, ended.id);
    } else if (!ended.settled && !(of.session.plannerAtWork && now - ended.at < PLANNER_MS)) {
      if (list.some(({ kind }) => isTold(kind))) of.ended = undefined;
      else ended.settled = true;
    }
  }

  /** The end of a run is no longer news, and those that were left alone meanwhile never heard of it. */
  private missed(of: Following, id: string): void {
    for (const phone of this.store.phones()) {
      const why = phone.push === undefined ? (this.troubles.lost(phone.id) ? 'the relay no longer knows it' : undefined) : this.rests.get(phone.id)?.why;
      if (why === undefined || of.told.get(phone.id)?.has(id)) continue;
      this.log(`a phone was not told that a run ended: ${why}.`);
      this.troubles.missed(phone.id);
    }
  }

  /** Whether it has waited long enough to be a person's: at Act the planner comes first. */
  private stood({ session }: Following, { kind }: Escalation, ms: number): boolean {
    if (session.supervisorActs) {
      if (kind === 'approval') return ms >= PLANNER_DECIDES_MS;
      if (PLANNER_FIRST.has(kind) && session.plannerAtWork && ms < PLANNER_MS) return false;
    }
    return ms >= STOOD_MS;
  }

  /** Tells what is due. In how long to look again, or undefined while there is nothing to look at. */
  private look(): number | undefined {
    const now = Date.now();
    const items: Item[] = [];
    for (const [sessionId, of] of this.following) {
      this.safely(() => this.refresh(of, now));
      const about = { session: sessionId, goal: of.session.currentGoal };
      for (const [id, { since, wait }] of of.standing) items.push({ id, sessionId, of, due: this.stood(of, wait, now - since), news: { ...about, kind: 'wait', wait } });
      if (of.ended) items.push({ id: of.ended.id, sessionId, of, due: of.ended.settled, news: { ...about, kind: 'ended', merge: of.ended.merge } });
    }
    if (items.length === 0) return undefined;
    const quiet = this.quiet(now);
    let owed = false;
    for (const phone of this.listening()) {
      const untold = items.filter(({ id, of }) => !of.told.get(phone.id)?.has(id));
      owed ||= untold.length > 0;
      const due = untold.filter((item) => item.due);
      if (quiet && due.length > 0 && !this.sending.has(phone.id) && !this.rested(phone.id, now)) void this.tell(phone, due);
    }
    return owed ? LOOK_MS : IDLE_LOOK_MS;
  }

  /** The phones that asked, read from disk now, so none that was removed is among them. */
  private listening(): PhoneThatAsked[] {
    try {
      if (!this.phones.hasRelay()) return [];
      return this.store.phones().filter((phone): phone is PhoneThatAsked => phone.push !== undefined);
    } catch {
      // A damaged list lets nobody in, and says so where the link reads it.
      return [];
    }
  }

  private async tell(phone: PhoneThatAsked, items: readonly Item[]): Promise<void> {
    this.sending.add(phone.id);
    let answer: NoticeAnswer;
    try {
      const words = noticeOf(items.map(({ news }) => news));
      const [{ id, sessionId, of }] = items;
      const about = this.unanswered.get(phone.id) ?? { session: sessionId, wait: id };
      this.unanswered.set(phone.id, about);
      answer = await this.send({
        endpoint: this.endpoint, identity: this.store.identity(), phone, words, about,
        ...(words.session === undefined ? {} : { workspace: of.workspace }),
      });
    } catch {
      // Not the error's words: they may be those of the notice.
      answer = { kind: 'failed', trouble: 'not-made', why: 'the notice could not be made' };
    } finally {
      this.sending.delete(phone.id);
    }
    this.safely(() => this.heard(phone, items, answer));
  }

  private heard(phone: PhoneThatAsked, items: readonly Item[], answer: NoticeAnswer): void {
    const failures = this.rests.get(phone.id)?.failures ?? 0;
    // Any answer but silence and a fault says whether it arrived.
    if (answer.kind !== 'failed') this.unanswered.delete(phone.id);
    switch (answer.kind) {
      case 'told':
        this.rests.delete(phone.id);
        for (const { id, of } of items) of.told.set(phone.id, (of.told.get(phone.id) ?? new Set()).add(id));
        this.troubles.over(phone.id);
        return;
      case 'gone':
        // Turned off, or handed over anew, while this one was under way: nothing was lost.
        if (!this.listening().some(({ id, push }) => id === phone.id && push === phone.push)) {
          this.rests.delete(phone.id);
          return;
        }
        // First, for a list that cannot be written: the same one would be tried at every look.
        this.leaveAlone(phone, backoff(failures), failures + 1, answer.why, `a phone lost its notices: ${answer.why}. They go on once Ordewell is opened on it.`);
        this.store.dropPush(phone.id, phone.push);
        this.rests.delete(phone.id);
        this.troubles.note(phone.id, answer.trouble);
        return;
      case 'wait':
        return this.wait(phone, answer.ms, failures, answer);
      case 'failed':
        return this.wait(phone, backoff(failures), failures + 1, answer);
    }
  }

  private wait(phone: PhoneThatAsked, ms: number, failures: number, { trouble, why }: { trouble: NoticeTrouble; why: string }): void {
    const spread = this.leaveAlone(phone, ms, failures, why, `a phone could not be sent a notice: ${why}. Trying again in ${minutesWords(ms)}.`);
    this.troubles.note(phone.id, trouble, spread);
  }

  /** `line` goes to the log unless it says what this phone's last lines did. For how long it is. */
  private leaveAlone(phone: PhoneThatAsked, ms: number, failures: number, why: string, line: string): number {
    const spread = ms * (1 + SPREAD * this.random());
    const logged = this.rests.get(phone.id)?.logged ?? new Set<string>();
    this.rests.set(phone.id, { until: Date.now() + spread, failures, why, logged: new Set([...logged, why]) });
    if (!logged.has(why)) this.log(line);
    return spread;
  }

  /** Whether this phone is to be left alone now. No rest is longer than the longest there is, whatever the clock did. */
  private rested(phoneId: string, now: number): boolean {
    const rest = this.rests.get(phoneId);
    if (!rest) return false;
    rest.until = Math.min(rest.until, now + LAST_RETRY_MS * (1 + SPREAD));
    return now < rest.until;
  }

  private quiet(now: number): boolean {
    const at = this.phones.lastActive(now);
    return at === undefined || now - at >= QUIET_MS;
  }

  /** Looks in `ms`, or sooner where it was to look sooner. */
  private lookIn(ms: number): void {
    const at = Date.now() + ms;
    if (this.stopped || at >= this.looksAt) return;
    clearTimeout(this.timer);
    this.looksAt = at;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.looksAt = Infinity;
      // Whatever became of this one, what waits is looked at again.
      let next: number | undefined = IDLE_LOOK_MS;
      // After a sleep not at once: whoever woke the computer may be about to use it.
      if (Date.now() - at < SLEPT_MS) this.safely(() => { next = this.look(); });
      if (next !== undefined) this.lookIn(next);
    }, ms);
    this.timer.unref();
  }

  private rest(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.looksAt = Infinity;
  }

  /** The pool calls in from the middle of a run, which no fault here may reach. */
  private safely(act: () => void): void {
    try {
      act();
    } catch (err) {
      if (this.faultSaid) return;
      this.faultSaid = true;
      this.log(`telling phones of a session failed: ${err instanceof Error ? err.name : 'unknown'}`);
    }
  }
}
