import {
  OFFICIAL_PUSH_URL, onPerson, readLiveHolder, sessionFileOf, type E2eStore, type Escalation, type EscalationKind, type PairedPhone, type Session, type SessionMessage,
} from '@ordewell/core';
import { NoticeMemory, type Kept, type Owed, type Told } from './noticeMemory';
import { isTold, noticeOf, type News } from './noticeWords';
import { NoticeTroubles, type NoticeTrouble } from './noticeTroubles';
import type { Phones } from './phones';
import { minutesWords } from './relayConnection';
import { sendNotice, type NoticeAnswer, type NoticeToSend } from './sendNotice';

/** What is answered within this is told to no phone. */
const STOOD_MS = 5_000;
/** How long nobody was at the computer before a phone is told. */
const QUIET_MS = 120_000;
/** How long nothing rings from a session on a phone it has just rung on. */
const REST_MS = 900_000;
/** How often what waits is looked at while a phone is still to hear of it. */
const LOOK_MS = 5_000;
/** The same while it is held back: until the run is at a stand, or the quiet after a notice is over. */
const HELD_LOOK_MS = 15_000;
/** The same while no phone is: one may ask for notices, or be paired, meanwhile. */
const IDLE_LOOK_MS = 60_000;
/** How long one daemon has to tell what another left behind. */
const TAKEN_MS = 60_000;
/** How long the end of a run is news. */
const END_NEWS_MS = 3_600_000;
/** How long a wait for input at Act is left to a planner that is at work. */
const PLANNER_MS = 600_000;
/** How long what a runner asks at Act is its planner's alone, as a question is in core (ADR-0053). */
const PLANNER_DECIDES_MS = 300_000;
/** An agent waits for the person, and nobody else can answer. Any other wait is told once nothing of the session goes on without them. */
const AT_ONCE: ReadonlySet<EscalationKind> = new Set<EscalationKind>(['input', 'checkpoint', 'planner', 'approval', 'usage-limit']);
/** A look this much later than it was to be: the computer slept. */
const SLEPT_MS = 30_000;
const FIRST_RETRY_MS = 60_000;
const LAST_RETRY_MS = 3_600_000;
/** Every wait is made up to this much longer, or all computers would return together. */
const SPREAD = 0.25;

/** Every notice of a session has the id of the last on the phone, whose place it takes. */
const ANY_WAIT = 'any';

const backoff = (failures: number): number => Math.min(FIRST_RETRY_MS * 2 ** Math.min(failures, 10), LAST_RETRY_MS);

type PhoneThatAsked = PairedPhone & { push: string };
type Watched = Pick<Session, 'currentGoal' | 'escalations' | 'plannerAtWork' | 'supervisorActs' | 'waitsForPerson'>;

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
  /** `left`: what waited as it settled, which the notice of the end then is about. */
  ended?: { id: string; at: number; goal: string; merge: boolean; left?: readonly Escalation[] };
  /** Since when nothing of it goes on without the person; undefined while something does. */
  still?: number;
  /** When something of it was last seen to go on. */
  moved: number;
  /** When a phone last opened it. */
  opened?: number;
  /** What each phone was told, by the phone's id. */
  told: Map<string, Told>;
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

/** What one phone is to hear of one session now. */
interface Item {
  sessionId: string;
  workspace: string;
  /** The ids it tells of. */
  ids: string[];
  words: NoticeToSend['words'];
}

export interface PhoneNoticesDeps {
  phones: Pick<Phones, 'hasRelay' | 'lastActive'>;
  store: E2eStore;
  /** Where notices go: the official endpoint unless a test runs its own. */
  endpoint?: string;
  send?: typeof sendNotice;
  log?: (line: string) => void;
  random?: () => number;
  /** Who holds a session now, or null for nobody. */
  holder?: (sessionId: string, workspace: string) => unknown;
}

/**
 * Tells the phones that asked for it when a session of this daemon needs a
 * person or its run ended (ADR-0088, "Push"). The pool says what its sessions
 * say; what waits is read from the session again before each notice, so one
 * that was answered is never told. A daemon started again tells of what is
 * new since, and of what the quiet after a notice held back ({@link NoticeMemory}).
 * Nothing here is waited for by a run.
 */
export class PhoneNotices {
  private readonly following = new Map<string, Following>();
  private readonly rests = new Map<string, Rest>();
  private readonly troubles: NoticeTroubles;
  private readonly memory: NoticeMemory;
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
  private readonly holder: NonNullable<PhoneNoticesDeps['holder']>;

  constructor({ phones, store, endpoint = OFFICIAL_PUSH_URL, send = sendNotice, log = (line) => console.error(`[web] ${line}`), random = Math.random, holder = readLiveHolder }: PhoneNoticesDeps) {
    this.phones = phones;
    this.store = store;
    this.troubles = new NoticeTroubles(store.dir);
    this.memory = new NoticeMemory(store.dir);
    this.holder = holder;
    this.endpoint = endpoint;
    this.send = send;
    this.log = log;
    this.random = random;
    if (this.leftBehind().length > 0) this.lookIn(HELD_LOOK_MS);
  }

  opened(sessionId: string, workspace: string, session: Watched): void {
    this.safely(() => {
      const kept = this.memory.of(sessionId)?.phones ?? {};
      // A run turned away is counted by the session object, so its id comes again with the next one.
      const told = new Map(Object.entries(kept).map(([id, one]) => [id, { ...one, ids: one.ids.filter((wait) => !wait.startsWith('blocked-run:')) }]));
      // Whoever opened it saw what waits, but for what a phone was to hear of and did not.
      const known = new Set(Object.values(kept).flatMap(({ ids, owed }) => [...ids, ...(owed?.ids ?? [])]));
      const waits = onPerson(session.escalations());
      const before = new Set(waits.filter(({ id, task }) => !known.has(id) && !(task && known.has(task.id))).map(({ id }) => id));
      const of: Following = { workspace, session, before, standing: new Map(), told, moved: Date.now() };
      this.following.set(sessionId, of);
      this.note(of, waits);
      this.keep(sessionId, of);
    });
  }

  /** A phone opened the session: its person has seen what there is, so the next thing may ring at once. */
  phoneOpened(sessionId: string): void {
    const of = this.following.get(sessionId);
    if (!of) return;
    of.opened = Date.now();
    if (of.ended?.left) of.ended = undefined;
    if (of.standing.size > 0) this.lookIn(STOOD_MS);
  }

  closed(sessionId: string): void {
    const of = this.following.get(sessionId);
    this.following.delete(sessionId);
    // A daemon that stops leaves what it owes to the next one.
    if (of && !this.stopped) this.safely(() => this.keep(sessionId, of, true));
    if (this.following.size === 0 && this.leftBehind().length === 0) this.rest();
  }

  /** Whether a phone is still to hear of something lately come, so that a daemon with nothing else to do stays to tell it. */
  holdsBack(): boolean {
    const now = Date.now();
    const lately = (at: number): boolean => now - at < REST_MS + IDLE_LOOK_MS;
    const phones = this.listening();
    return [...this.following.values()].some(({ standing, ended, moved, told }) => phones.some(({ id: phoneId }) => {
      const { at, ids = [] } = told.get(phoneId) ?? {};
      const since = [...standing].flatMap(([id, one]) => (ids.includes(id) ? [] : [one.since]));
      if (ended && !ids.includes(ended.id)) since.push(ended.at);
      return since.length > 0 && [...since, moved, at ?? 0].some(lately);
    }));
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
            if (running) of.moved = Date.now();
            if (!starting && !running && !scheduled) of.stopping = false;
            else if (!of.stopping) this.atWork(of);
          }
          break;
        case 'task_started':
          of.still = undefined;
          of.moved = Date.now();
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
    of.started = undefined;
    if (started === undefined) return;
    of.ended = { id: `run-ended:${started.at}`, at: Date.now(), goal: started.goal, merge: false };
    this.lookIn(STOOD_MS);
  }

  /** Takes the list as it stands. */
  private note(of: Following, list: readonly Escalation[]): void {
    const now = Date.now();
    const waits = onPerson(list).filter(({ id, kind }) => isTold(kind) && !of.before.has(id));
    const fresh = waits.some(({ id }) => !of.standing.has(id));
    of.standing = new Map(waits.map((wait) => [wait.id, { since: Math.min(of.standing.get(wait.id)?.since ?? now, now), wait }]));
    if (!fresh) return;
    // It came of work that has just ended, whatever stood before.
    of.still = undefined;
    this.lookIn(STOOD_MS);
  }

  /** Reads what waits afresh, whether anything goes on without the person, and whether the end of the run is still one to tell. */
  private refresh(of: Following, now: number): void {
    if (of.standing.size === 0 && !of.ended) return;
    const list = of.session.escalations();
    this.note(of, list);
    this.judgeStill(of, now);
    const { ended } = of;
    if (!ended) return;
    if (of.session.currentGoal !== ended.goal) {
      of.ended = undefined;
      return;
    }
    // As for what waits: a clock put back must not keep it for as long as that.
    ended.at = Math.min(ended.at, now);
    ended.merge = list.some(({ kind }) => kind === 'merge-all');
    if (!ended.left) {
      // The planner may start the next piece of work, and the run has then not ended.
      ended.at = of.still ?? now;
      if (!this.atStand(of, now)) return;
      ended.left = onPerson(list).filter(({ kind }) => isTold(kind));
    }
    const waited = ended.left.length > 0;
    ended.left = ended.left.filter(({ id }) => list.some((wait) => wait.id === id));
    // Somebody came back meanwhile and has seen it, or answered what it was about.
    if (!this.quiet(now) || (waited && ended.left.length === 0)) of.ended = undefined;
    else if (now - ended.at > END_NEWS_MS) {
      of.ended = undefined;
      this.missed(of, ended.id);
    }
  }

  /** A request that is still its planner's is about to be answered, or to be the person's: either way more is to come. */
  private judgeStill(of: Following, now: number): void {
    const planners = [...of.standing.values()].some(({ since, wait }) => AT_ONCE.has(wait.kind) && !this.stood(of, wait, now - since));
    if (!planners && of.session.waitsForPerson) {
      of.still = Math.min(of.still ?? now, now);
      return;
    }
    of.still = undefined;
    of.moved = now;
  }

  /** For as long as the moment between two pieces of work may last. */
  private atStand({ still }: Following, now: number): boolean {
    return still !== undefined && now - still >= STOOD_MS;
  }

  /** The end of a run is no longer news, and those that were left alone meanwhile never heard of it. */
  private missed(of: Following, id: string): void {
    for (const phone of this.store.phones()) {
      const why = phone.push === undefined ? (this.troubles.lost(phone.id) ? 'the relay no longer knows it' : undefined) : this.rests.get(phone.id)?.why;
      if (why === undefined || of.told.get(phone.id)?.ids.includes(id)) continue;
      this.log(`a phone was not told that a run ended: ${why}.`);
      this.troubles.missed(phone.id);
    }
  }

  /** Whether it has waited long enough to be a person's: at Act the planner comes first. */
  private stood({ session }: Following, { kind }: Escalation, ms: number): boolean {
    if (session.supervisorActs) {
      if (kind === 'approval') return ms >= PLANNER_DECIDES_MS;
      if (kind === 'input' && session.plannerAtWork && ms < PLANNER_MS) return false;
    }
    return ms >= STOOD_MS;
  }

  /** Tells what is due. In how long to look again, or undefined while there is nothing to look at. */
  private look(): number | undefined {
    const now = Date.now();
    const quiet = this.quiet(now);
    const phones = this.listening();
    let next: number | undefined;
    const again = (ms: number): void => { next = Math.min(next ?? ms, ms); };
    const due = new Map<string, Item[]>();
    for (const [sessionId, of] of this.following) {
      this.safely(() => this.refresh(of, now));
      if (of.standing.size > 0 || of.ended) again(of.ended && !of.ended.left && of.still !== undefined ? LOOK_MS : IDLE_LOOK_MS);
      for (const phone of phones) {
        const { item, untold } = this.itemFor(sessionId, of, phone.id, now);
        if (!item) {
          if (untold) again(of.still !== undefined || untold === 'soon' ? LOOK_MS : HELD_LOOK_MS);
        } else if (this.resting(of, of.told.get(phone.id), now)) again(HELD_LOOK_MS);
        else {
          again(LOOK_MS);
          due.set(phone.id, [...due.get(phone.id) ?? [], item]);
        }
      }
      this.safely(() => this.keep(sessionId, of));
    }
    for (const [sessionId, { workspace, phones: told }] of this.leftBehind()) {
      again(HELD_LOOK_MS);
      for (const phone of phones) {
        const { at, owed } = told[phone.id] ?? {};
        const taken = owed?.taken !== undefined && Math.abs(now - owed.taken) < TAKEN_MS;
        if (at === undefined || !owed || taken || this.resting({}, { at }, now)) continue;
        due.set(phone.id, [...due.get(phone.id) ?? [], { sessionId, workspace, ids: owed.ids, words: owed.words }]);
      }
    }
    if (quiet) {
      for (const phone of phones) {
        // One at a time: what the others are about is read again after its answer.
        const [item, ...more] = due.get(phone.id) ?? [];
        if (item && !this.sending.has(phone.id) && !this.rested(phone.id, now)) void this.tell(phone, item).then(() => { if (more.length > 0) this.lookIn(0); });
      }
    }
    return next;
  }

  /**
   * What the phone is to hear of the session, where something is due that it
   * was not told: all that waits, since it takes the place of its last notice.
   * `untold`: something is still to become due, and `soon` whatever the rest does.
   */
  private itemFor(sessionId: string, of: Following, phoneId: string, now: number): { item?: Item; untold?: 'soon' | 'held' } {
    const told = of.told.get(phoneId);
    const heard = (id: string): boolean => told?.ids.includes(id) ?? false;
    const waits: Escalation[] = [];
    let fresh = false;
    let untold: 'soon' | 'held' | undefined;
    for (const [id, { since, wait }] of of.standing) {
      const atOnce = AT_ONCE.has(wait.kind);
      const stood = this.stood(of, wait, now - since);
      const due = stood && (atOnce || this.atStand(of, now));
      // What is about to be due goes with a notice that goes anyway.
      if (due || heard(id) || (stood && of.still !== undefined)) waits.push(wait);
      if (heard(id)) continue;
      if (due) fresh = true;
      else if (atOnce || untold !== 'soon') untold = atOnce ? 'soon' : 'held';
    }
    const { ended } = of;
    let ends = ended !== undefined && !heard(ended.id);
    if (ended && ends) {
      if (!ended.left) {
        untold ??= 'held';
        ends = false;
      } else if (ended.left.length > 0 && told && told.at >= of.moved && !fresh) {
        // It was told what waits since the last work ended: the end is no news on top.
        this.tellOf(of, phoneId, told.at, [ended.id]);
        ends = false;
      }
    }
    if (!fresh && !ends) return { untold };
    const about = { session: sessionId, goal: of.session.currentGoal };
    const left = ends && ended?.left ? ended.left.filter(({ id }) => !waits.some((wait) => wait.id === id)) : [];
    const news: News[] = [...left, ...waits].map((wait) => ({ ...about, kind: 'wait', wait }));
    if (news.length === 0) news.push({ ...about, kind: 'ended', merge: ended?.merge ?? false });
    const ids = [...news.flatMap((one) => (one.kind === 'wait' ? [one.wait.id] : [])), ...(ends && ended ? [ended.id] : [])];
    return { item: { sessionId, workspace: of.workspace, ids, words: noticeOf(news) }, untold };
  }

  /** Whether the session rang there within the last 15 minutes and its person has not been back since. */
  private resting({ opened }: Pick<Following, 'opened'>, told: Pick<Told, 'at'> | undefined, now: number): boolean {
    if (!told) return false;
    const at = Math.min(told.at, now);
    told.at = at;
    if (now - at >= REST_MS) return false;
    const active = this.phones.lastActive(now);
    return !(opened !== undefined && opened > at) && !(active !== undefined && active > at);
  }

  private tellOf(of: Pick<Following, 'told'>, phoneId: string, at: number, ids: readonly string[]): void {
    of.told.set(phoneId, { at, ids: [...new Set([...of.told.get(phoneId)?.ids ?? [], ...ids])] });
  }

  /** Writes down what the quiet needs to know after a restart: who was told when, and what is held back. */
  private keep(sessionId: string, of: Following, closed = false): void {
    if (of.told.size === 0) return;
    const now = Date.now();
    const phones: Kept['phones'] = {};
    for (const [phoneId, told] of of.told) {
      const { at, ids } = told;
      const owed = this.owedOf(of, ids, this.itemFor(sessionId, of, phoneId, now).item, sessionId);
      of.told.set(phoneId, { at, ids, ...(owed ? { owed } : {}) });
      if (owed || now - at < REST_MS) phones[phoneId] = { at, ids, ...(owed ? { owed } : {}) };
    }
    this.memory.change(sessionId, (kept) => {
      // Another daemon may have the session open too: what it wrote of phones this one knows nothing of stays.
      const all = { ...kept?.phones };
      for (const phoneId of of.told.keys()) if (!phones[phoneId]) delete all[phoneId];
      return { workspace: of.workspace, ...(closed ? { closed: true as const } : {}), phones: Object.assign(all, phones) };
    });
  }

  /** `item`, and what an agent waits for that is not due yet: it is not to be taken for what whoever opens the session next saw. */
  private owedOf({ standing, session }: Following, told: readonly string[], item: Item | undefined, sessionId: string): Owed | undefined {
    const soon = [...standing.values()].flatMap(({ wait }) => (AT_ONCE.has(wait.kind) && !told.includes(wait.id) && !item?.ids.includes(wait.id) ? [wait] : []));
    if (!item && soon.length === 0) return undefined;
    const ids = [...item?.ids ?? [], ...soon.map(({ id }) => id)];
    return {
      ids: [...ids, ...ids.flatMap((id) => standing.get(id)?.wait.task?.id ?? [])],
      words: item?.words ?? noticeOf(soon.map((wait) => ({ session: sessionId, goal: session.currentGoal, kind: 'wait', wait }))),
    };
  }

  /** Marks what another daemon left as this one's to tell, or as anybody's again. */
  private take(phoneId: string, sessionId: string, taken: number | undefined): void {
    this.memory.change(sessionId, (kept) => {
      const told = kept?.phones[phoneId];
      if (!kept || !told?.owed) return kept;
      const { ids, words } = told.owed;
      return { ...kept, phones: { ...kept.phones, [phoneId]: { ...told, owed: { ids, words, ...(taken === undefined ? {} : { taken }) } } } };
    });
  }

  /** What a daemon that is gone still owed, of the sessions nobody has opened since. */
  private leftBehind(): [string, Kept][] {
    return [...this.memory.all()].filter(([id, { workspace, closed, phones }]) => {
      if (closed || this.following.has(id) || !Object.values(phones).some(({ owed }) => owed)) return false;
      try {
        return this.holder(id, workspace) === null && sessionFileOf(id, workspace) !== null;
      } catch {
        return false;
      }
    });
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

  private async tell(phone: PhoneThatAsked, item: Item): Promise<void> {
    this.sending.add(phone.id);
    let answer: NoticeAnswer;
    try {
      const { sessionId, workspace, words } = item;
      if (!this.following.has(sessionId)) this.take(phone.id, sessionId, Date.now());
      answer = await this.send({ endpoint: this.endpoint, identity: this.store.identity(), phone, words, about: { session: sessionId, wait: ANY_WAIT }, workspace });
    } catch {
      // Not the error's words: they may be those of the notice.
      answer = { kind: 'failed', trouble: 'not-made', why: 'the notice could not be made' };
    } finally {
      this.sending.delete(phone.id);
    }
    this.safely(() => this.heard(phone, item, answer));
  }

  private rang(phoneId: string, { sessionId, ids }: Item): void {
    const now = Date.now();
    const of = this.following.get(sessionId);
    if (of) {
      this.tellOf(of, phoneId, now, ids);
      this.keep(sessionId, of);
      return;
    }
    this.memory.change(sessionId, (kept) => kept && { ...kept, phones: { ...kept.phones, [phoneId]: { at: now, ids } } });
  }

  private heard(phone: PhoneThatAsked, item: Item, answer: NoticeAnswer): void {
    const failures = this.rests.get(phone.id)?.failures ?? 0;
    if (answer.kind !== 'told' && !this.following.has(item.sessionId)) this.take(phone.id, item.sessionId, undefined);
    switch (answer.kind) {
      case 'told':
        this.rests.delete(phone.id);
        this.rang(phone.id, item);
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
