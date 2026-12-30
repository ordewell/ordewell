import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import type { Escalation, EscalationOption, IsolationMergeBlock } from '@ordewell/core';
import type { EscalationAnswer, HostToWebview } from '../../shared/protocol';
import { useChatBridge } from '../../bridge';
import type { KeptDraft } from '../touch';

/** A refusal is kept apart from the list: a stale entry has left it by the time the host says so. */
export interface Refusal {
  key: number;
  /** What was answered, and how: its card says so while it is still listed. */
  escalationId: string;
  option: EscalationOption;
  title: string;
  message: string;
  /** A Merge all it stopped was held by the user's checkout. */
  heldBy?: IsolationMergeBlock[];
}

/** What a wait of the run itself is listed under; a task names itself. */
const RUN_TITLES: Partial<Record<Escalation['kind'], string>> = {
  'merge-all': 'The run is waiting to be merged',
  'blocked-run': 'The run could not start',
  planner: 'The planner is waiting on you',
};

/** What a form asks for: an answer to a question, or a note that goes with a button. */
export const noteLabel = (option: EscalationOption): string => (option.id === 'reply' ? 'Your answer' : option.note === 'required' ? 'Note (required)' : 'Note (optional)');

export const taskLabel = (e: Escalation): string => (e.task ? `${e.task.ref} ${e.task.title}` : RUN_TITLES[e.kind] ?? 'This run');

/** Where a wait below the root is, `In plan 1/2: Reports › CSV writer`; none for the root's own. */
export const escalationOrigin = (e: Pick<Escalation, 'plan'>): string | undefined => (e.plan ? `In plan ${e.plan.node}: ${e.plan.titles.join(' › ')}` : undefined);

/** The plan that holds it, by its own title. */
export const escalationPlanTitle = (plan: NonNullable<Escalation['plan']>): string => plan.titles.at(-1) ?? plan.node;

export interface EscalationAnswers {
  /** The option each escalation's answer in flight was, by escalation id. */
  sending: ReadonlyMap<string, string>;
  refusals: readonly Refusal[];
  answer(escalation: Escalation, option: EscalationOption, text: string, confirmed: boolean): void;
  dismiss(key: number): void;
}

/** What a list draws and more than one may share: it outlives each of them. */
class Shared<T> {
  private readonly listeners = new Set<() => void>();
  constructor(private value: T) {}
  readonly get = (): T => this.value;
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  set(next: T): void {
    this.value = next;
    for (const listener of [...this.listeners]) listener();
  }
}

// One count for all: a list that goes from one session to another tells their refusals apart by it.
let nextRefusal = 0;

/** The answers in flight and the host's refusals (ADR-0053), for whoever holds them to hand every `receive` the host's messages. */
export class AnswersInFlight extends Shared<Pick<EscalationAnswers, 'sending' | 'refusals'>> {
  private readonly requests = new Map<string, { escalation: Escalation; option: EscalationOption }>();
  // Prefixed per page: a reload starts the count again, and an answer still on its way to the old page must not match.
  private readonly prefix = Math.random().toString(36).slice(2);
  private nextRequest = 0;

  /** `onTaken` hears of each answer the host accepted. */
  constructor(private readonly onTaken?: (escalationId: string, option: EscalationOption) => void) {
    super({ sending: new Map(), refusals: [] });
  }

  readonly receive = (msg: HostToWebview): void => {
    if (msg?.type !== 'escalationAnswered') return;
    const request = this.requests.get(msg.requestId);
    if (!request) return;
    this.requests.delete(msg.requestId);
    const { escalation, option } = request;
    const { refusals } = this.get();
    const sending = new Map(this.get().sending);
    sending.delete(escalation.id);
    if (msg.ok) this.onTaken?.(escalation.id, option);
    this.set({
      sending,
      refusals: msg.ok ? refusals : [...refusals, {
        key: nextRefusal++,
        escalationId: escalation.id,
        option,
        title: `${option.label}: ${taskLabel(escalation)}`,
        message: msg.message,
        ...(msg.heldBy ? { heldBy: msg.heldBy } : {}),
      }],
    });
  };

  answer(send: (answer: EscalationAnswer) => void, escalation: Escalation, option: EscalationOption, text: string, confirmed: boolean): void {
    const requestId = `${this.prefix}-${this.nextRequest++}`;
    this.requests.set(requestId, { escalation, option });
    const { sending, refusals } = this.get();
    // This answer's own result is the word on it now.
    this.set({ sending: new Map(sending).set(escalation.id, option.label), refusals: refusals.filter((r) => r.escalationId !== escalation.id) });
    send({ requestId, id: escalation.id, option: option.id, ...(text.trim() ? { note: text.trim() } : {}), ...(confirmed ? { confirmed: true } : {}) });
  }

  readonly dismiss = (key: number): void => this.set({ ...this.get(), refusals: this.get().refusals.filter((r) => r.key !== key) });
}

export function useAnswersInFlight(flight: AnswersInFlight, send: (answer: EscalationAnswer) => void): EscalationAnswers {
  const { sending, refusals } = useSyncExternalStore(flight.subscribe, flight.get);
  const answer = useCallback<EscalationAnswers['answer']>((...given) => flight.answer(send, ...given), [flight, send]);
  return { sending, refusals, answer, dismiss: flight.dismiss };
}

/**
 * A chat's own answers, held above the inbox's control so a refusal that
 * outlives its entry still has a control to show it from. The list itself is
 * the host's, replaced whole on every update.
 */
export function useEscalationAnswers(send: (answer: EscalationAnswer) => void): EscalationAnswers {
  const bridge = useChatBridge();
  const [flight] = useState(() => new AnswersInFlight());
  useEffect(() => bridge.subscribe(flight.receive), [bridge, flight]);
  return useAnswersInFlight(flight, send);
}

/** An answer in the making: an option that asks a question or takes a note waits for them before it is sent. */
interface Drafting {
  escalationId: string;
  option: EscalationOption;
}

/** The form that is open, and every note written and not delivered, by the wait and the answer it is for. */
interface Notes {
  drafting: Drafting | null;
  texts: Readonly<Record<string, string>>;
}

const NO_NOTES: Notes = { drafting: null, texts: {} };

const noteKey = (escalationId: string, option: EscalationOption): string => `${escalationId} ${option.id}`;

function readNotes(kept: KeptDraft | undefined): Notes {
  const text = kept?.read();
  // Only this file writes it.
  return text ? JSON.parse(text) as Notes : NO_NOTES;
}

/** Where a refusal is drawn: on the card it is about, or above the list once that has gone. */
export type RefusalPlace = 'card' | 'list';

/** What the lists that share their refusals have told of them: one list tells each. */
export interface SharedTold {
  readonly by: Map<number, { list: RefusalsTold; place: RefusalPlace }>;
  /** The lists that are drawn. The last one answered in, or else opened, tells what comes next. */
  readonly lists: RefusalsTold[];
}

/** One list's part in telling refusals. */
export class RefusalsTold {
  constructor(private readonly shared: SharedTold = { by: new Map(), lists: [] }) {}

  readonly join = (): (() => void) => {
    this.shared.lists.push(this);
    return () => this.leave();
  };

  private leave(): void {
    const at = this.shared.lists.indexOf(this);
    if (at >= 0) this.shared.lists.splice(at, 1);
  }

  /** The person answers here, so this is where they look for the result. */
  lead(): void {
    this.leave();
    this.shared.lists.push(this);
  }

  says(key: number, place: RefusalPlace): boolean {
    const told = this.shared.by.get(key);
    if (told) return told.list === this && told.place === place;
    // A list being mounted has not joined yet.
    return (this.shared.lists.at(-1) ?? this) === this;
  }

  /** True where it had not been told, and this list is the one to. */
  tell(key: number, place: RefusalPlace): boolean {
    if (this.shared.by.has(key) || !this.says(key, place)) return false;
    this.shared.by.set(key, { list: this, place });
    return true;
  }
}

export class AnswerNotes extends Shared<Notes> {
  /** `kept` is where the notes outlive this page, `seen` the last refusal whose note has had its form back. */
  constructor(private readonly kept?: KeptDraft, public seen?: number) {
    super(readNotes(kept));
  }

  override set(next: Notes): void {
    super.set(next);
    this.kept?.write(next.drafting || Object.keys(next.texts).length > 0 ? JSON.stringify(next) : '');
  }

  draft(drafting: Drafting | null): void {
    this.set({ ...this.get(), drafting });
  }

  textOf({ escalationId, option }: Drafting): string {
    return this.get().texts[noteKey(escalationId, option)] ?? '';
  }

  write({ escalationId, option }: Drafting, text: string): void {
    this.set({ ...this.get(), texts: { ...this.get().texts, [noteKey(escalationId, option)]: text } });
  }

  readonly forget = (escalationId: string, option: EscalationOption): void => {
    const left = noteKey(escalationId, option);
    this.set({ ...this.get(), texts: Object.fromEntries(Object.entries(this.get().texts).filter(([key]) => key !== left)) });
  };
}

export interface WaitAnswers extends Pick<EscalationAnswers, 'sending' | 'refusals' | 'dismiss'> {
  /** The one open form. `asked` where this list was just asked for it, and so gives it the focus. */
  form: (Drafting & { note: string; asked: boolean }) | null;
  /** Sends the option, or opens its form where it asks a question or takes a note. */
  choose(escalation: Escalation, option: EscalationOption): void;
  write(text: string): void;
  /** Sends the open form, unless a note it requires is missing. */
  submit(confirmed: boolean): void;
  /** Left on purpose, so its note goes with it. */
  cancel(): void;
  /** For {@link useRefusalTold}. */
  told: RefusalsTold;
}

export interface WaitAnswersOptions {
  /** Given by lists that share their refusals and may be drawn at once. */
  sharedTold?: SharedTold;
  /** Only a refusal that has just come reopens its form, not an older one left as the last when a newer goes. */
  reopenNewOnly?: boolean;
}

/**
 * How a wait on the user is answered (ADR-0053), for a list that draws it its
 * own way: the chat's inbox, the phone's and Desktop's Needs you.
 */
export function useWaitAnswers(escalations: readonly Escalation[], answers: EscalationAnswers, notes: AnswerNotes, { sharedTold, reopenNewOnly = false }: WaitAnswersOptions = {}): WaitAnswers {
  const { drafting } = useSyncExternalStore(notes.subscribe, notes.get);
  const { sending, refusals, dismiss } = answers;
  // A form found open, or back after a refusal, was not asked for just now, so it takes no focus, and brings no keyboard up.
  const [asked, setAsked] = useState<Drafting | null>(null);
  const [told] = useState(() => new RefusalsTold(sharedTold));
  // Before the effect that tells a refusal: a list just opened may have one to tell.
  useLayoutEffect(() => told.join(), [told]);

  // A draft belongs to an escalation that may end under it: nothing is left to answer then.
  useEffect(() => {
    if (drafting && !escalations.some((e) => e.id === drafting.escalationId)) notes.draft(null);
  }, [escalations, drafting, notes]);

  // A refused note is back in its form, unless the person has another open by now.
  const latest = refusals.at(-1);
  useEffect(() => {
    if (!latest || latest.key === notes.seen) return;
    if (reopenNewOnly && notes.seen !== undefined && latest.key < notes.seen) return;
    notes.seen = latest.key;
    const refused = { escalationId: latest.escalationId, option: latest.option };
    if (!notes.get().drafting && notes.textOf(refused) && escalations.some((e) => e.id === refused.escalationId)) notes.draft(refused);
  }, [latest, notes, reopenNewOnly]);

  const send = (escalation: Escalation, option: EscalationOption, text: string, confirmed: boolean): void => {
    // The note stays until the answer is taken: a refused one is there to be answered again.
    notes.draft(null);
    told.lead();
    answers.answer(escalation, option, text, confirmed);
  };

  return {
    sending,
    refusals,
    dismiss,
    told,
    form: drafting && { ...drafting, note: notes.textOf(drafting), asked: drafting === asked },
    choose: (escalation, option) => {
      if (!option.confirm && !option.note) return send(escalation, option, '', false);
      const next = { escalationId: escalation.id, option };
      setAsked(next);
      notes.draft(next);
    },
    write: (text) => { if (drafting) notes.write(drafting, text); },
    submit: (confirmed) => {
      const escalation = escalations.find((e) => e.id === drafting?.escalationId);
      if (!drafting || !escalation) return;
      const note = notes.textOf(drafting);
      if (drafting.option.note === 'required' && !note.trim()) return;
      send(escalation, drafting.option, note, confirmed);
    },
    cancel: () => {
      if (!drafting) return;
      notes.draft(null);
      notes.forget(drafting.escalationId, drafting.option);
    },
  };
}

/** A refusal is said and brought into sight where it is first drawn; one whose card goes later moves without a word. */
export function useRefusalTold(key: number, place: RefusalPlace, told: RefusalsTold): { ref: RefObject<HTMLDivElement>; first: boolean } {
  const ref = useRef<HTMLDivElement>(null);
  const first = told.says(key, place);
  useEffect(() => {
    if (told.tell(key, place)) ref.current?.scrollIntoView({ block: 'nearest' });
  }, [told, key, place, first]);
  return { ref, first };
}
