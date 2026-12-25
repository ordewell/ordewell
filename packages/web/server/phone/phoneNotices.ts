import {
  OFFICIAL_PUSH_URL, onPerson, type E2eStore, type Escalation, type PairedPhone, type Session, type SessionMessage,
} from '@ordewell/core';
import { isTold, noticeOf, type News } from './noticeWords';
import type { Phones } from './phones';
import { sendNotice, type NoticeAnswer } from './sendNotice';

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
const FIRST_RETRY_MS = 60_000;
const LAST_RETRY_MS = 3_600_000;
/** Every wait is made up to this much longer, or all computers would return together. */
const SPREAD = 0.25;

type PhoneThatAsked = PairedPhone & { push: string };
type Watched = Pick<Session, 'currentGoal' | 'escalations' | 'plannerAtWork'>;

interface Following {
  workspace: string;
  session: Watched;
  /** What waited when the session was opened: whoever opened it saw it. */
  before: ReadonlySet<string>;
  /** Since when each thing a phone is told of has waited, by its id. */
  standing: Map<string, { since: number; wait: Escalation }>;
  /** When the run under way started its first task. */
  started?: number;
  ended?: { id: string; at: number; settled: boolean; merge: boolean };
  /** The ids each phone was told of, by the phone's id. */
  told: Map<string, Set<string>>;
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
  /** Until when each phone is left alone, and how often in a row it could not be told. */
  private readonly rests = new Map<string, { until: number; failures: number }>();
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
          break;
        case 'task_started':
          of.started ??= Date.now();
          of.ended = undefined;
          break;
        case 'execution_stopped':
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

  /** The run ended by itself: a stopped one has no start left here. */
  private concluded(of: Following): void {
    const { started } = of;
    const now = Date.now();
    of.started = undefined;
    if (started === undefined || !this.quiet(now)) return;
    of.ended = { id: `run-ended:${started}`, at: now, settled: false, merge: false };
    this.lookIn(STOOD_MS);
  }

  /** Takes the list as it stands. */
  private note(of: Following, list: readonly Escalation[]): void {
    const now = Date.now();
    const waits = onPerson(list).filter(({ id, kind }) => isTold(kind) && !of.before.has(id));
    const fresh = waits.some(({ id }) => !of.standing.has(id));
    of.standing = new Map(waits.map((wait) => [wait.id, { since: of.standing.get(wait.id)?.since ?? now, wait }]));
    if (fresh) this.lookIn(STOOD_MS);
  }

  /** Reads what waits afresh, and whether the end of the run is still one to tell. */
  private refresh(of: Following, now: number): void {
    const { ended } = of;
    if (of.standing.size === 0 && !ended) return;
    const list = of.session.escalations();
    this.note(of, list);
    if (!ended || now - ended.at < STOOD_MS) return;
    // Somebody came back meanwhile, and has seen it.
    if (now - ended.at > END_NEWS_MS || !this.quiet(now)) of.ended = undefined;
    else if (!ended.settled) {
      if (of.session.plannerAtWork && now - ended.at < PLANNER_MS) return;
      if (list.some(({ kind }) => isTold(kind))) of.ended = undefined;
      else of.ended = { ...ended, settled: true, merge: list.some(({ kind }) => kind === 'merge-all') };
    }
  }

  /** Tells what is due. In how long to look again, or undefined while there is nothing to look at. */
  private look(): number | undefined {
    const now = Date.now();
    const items: Item[] = [];
    for (const [sessionId, of] of this.following) {
      this.safely(() => this.refresh(of, now));
      const about = { session: sessionId, goal: of.session.currentGoal };
      for (const [id, { since, wait }] of of.standing) items.push({ id, sessionId, of, due: now - since >= STOOD_MS, news: { ...about, kind: 'wait', wait } });
      if (of.ended) items.push({ id: of.ended.id, sessionId, of, due: of.ended.settled, news: { ...about, kind: 'ended', merge: of.ended.merge } });
    }
    if (items.length === 0) return undefined;
    const quiet = this.quiet(now);
    let owed = false;
    for (const phone of this.listening()) {
      const untold = items.filter(({ id, of }) => !of.told.get(phone.id)?.has(id));
      owed ||= untold.length > 0;
      const due = untold.filter((item) => item.due);
      if (quiet && due.length > 0 && !this.sending.has(phone.id) && now >= (this.rests.get(phone.id)?.until ?? 0)) void this.tell(phone, due);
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
      answer = await this.send({
        endpoint: this.endpoint, identity: this.store.identity(), phone, words, about: { session: sessionId, wait: id },
        ...(words.session === undefined ? {} : { workspace: of.workspace }),
      });
    } catch {
      // Not the error's words: they may be those of the notice.
      answer = { kind: 'failed', why: 'the notice could not be made' };
    } finally {
      this.sending.delete(phone.id);
    }
    this.safely(() => this.heard(phone, items, answer));
  }

  private heard(phone: PhoneThatAsked, items: readonly Item[], answer: NoticeAnswer): void {
    const failures = this.rests.get(phone.id)?.failures ?? 0;
    switch (answer.kind) {
      case 'told':
        this.rests.delete(phone.id);
        for (const { id, of } of items) of.told.set(phone.id, (of.told.get(phone.id) ?? new Set()).add(id));
        return;
      case 'gone':
        this.store.dropPush(phone.id, phone.push);
        return;
      case 'wait':
        return this.leaveAlone(phone, answer.ms, failures);
      case 'failed':
        if (failures === 0) this.log(`a phone could not be sent a notice: ${answer.why}. Trying again later.`);
        return this.leaveAlone(phone, Math.min(FIRST_RETRY_MS * 2 ** Math.min(failures, 10), LAST_RETRY_MS), failures + 1);
    }
  }

  private leaveAlone(phone: PhoneThatAsked, ms: number, failures: number): void {
    this.rests.set(phone.id, { until: Date.now() + ms * (1 + SPREAD * this.random()), failures });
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
      this.safely(() => { next = this.look(); });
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
