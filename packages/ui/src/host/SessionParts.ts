import type { AdoptSessionResponse, ConversationPart, PlanRow, ResearchLogEntry, SessionChatPart, SessionFrame, SessionPlanPart, StreamStamp, SurfacePlan } from '@ordewell/core';
import { entryStart, joinConversation, planRows, readPlanPart, runNotice, stampOf, type ConversationView, type PlanReading } from '@ordewell/core/plan-utils';
import type { DaemonSessionState } from './DaemonStream';
import type { DaemonRouteParams } from './daemonTransport';
import type { SessionView } from './SessionView';

/** What `sessions.load` may answer one that asks for a part: a computer older than the parts answers the whole session. */
export type PartAnswer = AdoptSessionResponse | SessionChatPart | SessionPlanPart;

export interface SessionPartsPorts {
  view: SessionView;
  ask(params: DaemonRouteParams): Promise<PartAnswer>;
  /** What of the stream the view accounts for; undefined while it is read anew. */
  heard(): StreamStamp | undefined;
  showPlan(plan: SurfacePlan): void;
  /** The run was shown anew with it, as a snapshot of the socket's would be. */
  shown(): void;
  /** The plan is to be read: now, or once more behind the read that is out. */
  wantPlan(): void;
  /** Whether the chat on screen may show what the computer does not have: words on their way, or a turn stopped here alone. */
  unsure(): boolean;
  /** A frame that could not be told before its tasks were there. */
  tell(frame: SessionFrame): void;
}

/** Drawn where the conversation was cut: older messages are read from the computer. */
export const EARLIER_LINE: ResearchLogEntry['id'] = 'earlier-on-the-computer';
const EARLIER_WORDS = 'Earlier messages are on the computer.';

/**
 * How far behind the newest entry a client holds the next part begins, and how
 * much further to the person's own message before that: what a turn wrote late
 * stands among the entries before its end, never far behind them.
 */
const OVERLAP = 10;
const MOST_OVERLAP = 40;

interface Memory {
  v: 1;
  sessionId: string;
  goal: string;
  /** Absent for one whose turn ran: what it has shown since is asked for whole. */
  position?: StreamStamp;
  chat: HeldChat;
  view: ConversationView;
  /** As it was read, for the next to be the difference from. `stale`: it had changed, and that read was still out. */
  plan?: { reading: string; rows: PlanRow[]; plan: Omit<SurfacePlan, 'tasks'>; run: PlanReading['run']; stale: boolean };
  /** The run as the socket had moved it on since, to be drawn: a task by its id where it is as it was read. */
  run?: Omit<PlanReading['run'], 'tasks'> & { tasks: (PlanReading['run']['tasks'][number] | string)[] };
  /** What was told and could not be shown yet. */
  told?: SessionFrame[];
}

interface HeldChat {
  conversation: ConversationPart;
  earlier?: string;
}

/**
 * A session read in parts (ADR-0090, "Opening a session"): the chat first, then
 * the plan with its run, each later as the difference from what is held.
 *
 * The socket never waits for a plan on its way. What it tells of the run
 * meanwhile is folded in at once and kept, and laid again over the plan once
 * that is there: the plan is shown only when the socket has told everything
 * the plan was read with, so nothing told before is applied after it, and
 * nothing told since is lost under it.
 */
export class SessionParts {
  private chat: HeldChat | null = null;
  private reading: PlanReading | null = null;
  /** The newest of the stream that the view has, kept when the stream it came on has ended. */
  private at: StreamStamp | undefined;
  /** While the run on screen is older than the chat: where that began, and what was told since. */
  private owed: { since: StreamStamp; told: SessionFrame[] } | null = null;
  /** A plan ahead of the socket. */
  private ahead: { reading: PlanReading; position: StreamStamp } | null = null;
  private shown = false;
  /** How often the plan was to be read, and up to which of those it was. */
  private wanted = 0;
  private got = 0;
  /** Counts chats read, so a plan asked for under an earlier one is not laid under this one. */
  private chats = 0;

  constructor(private readonly ports: SessionPartsPorts) {}

  /** Whether the plan was never shown yet: a surface says so where it would be. */
  get missing(): boolean {
    return this.owed !== null && !this.shown;
  }

  /** Where the conversation held begins, when older messages are on the computer: `SessionChatPart.earlier`. */
  get earlier(): string | undefined {
    return this.chat?.earlier;
  }

  /** The plan changed: until a read of it from now on is there, the one held is not how it stands. */
  planMoved(): void {
    this.wanted += 1;
  }

  /** What to ask the chat with. What is on screen is not said to be held where it may not be the computer's. */
  chatQuery(redraw = this.ports.unsure()): Record<string, string> {
    const after = this.chat && overlapOf(this.chat.conversation);
    return {
      part: 'chat',
      ...(this.at && this.chat && !redraw ? { since: `${this.at.stream}.${this.at.seq}` } : {}),
      ...(after ? { after } : {}),
    };
  }

  /** A chat's answer as the stream draws it; null for the whole session of an older computer. */
  took(answer: PartAnswer): DaemonSessionState | null {
    if (!('part' in answer) || answer.part !== 'chat') {
      this.forget();
      return null;
    }
    const { position } = answer;
    if (answer.unchanged) {
      // A plan still owed, or whose read was lost on the way, is no less so.
      if (this.owed || this.wanted > this.got) this.ports.wantPlan();
      return { conversation: {}, position, unchanged: true };
    }
    this.chats += 1;
    this.ahead = null;
    this.wanted += 1;
    const part = answer.conversation ?? {};
    const joined = this.chat && answer.joins !== undefined;
    const earlier = joined ? this.chat!.earlier : answer.earlier;
    this.chat = { conversation: joined ? joinConversation(this.chat!.conversation, part, answer.joins!) : part, ...(earlier !== undefined ? { earlier } : {}) };
    this.owed = { since: position, told: [] };
    this.ports.wantPlan();
    return {
      conversation: { ...withLine(this.chat), ...(answer.trimmedAt ? { trimmedAt: answer.trimmedAt } : {}) },
      ...(answer.run ? { run: { ...this.ports.view.run.current, ...answer.run } } : {}),
      ...(answer.plannerTurnId ? { plannerTurnId: answer.plannerTurnId } : {}),
      ...(answer.plannerTurn ? { plannerTurn: answer.plannerTurn } : {}),
      approvals: answer.approvals ?? [],
      position,
    };
  }

  /** Whether a frame waits for the run's tasks to be told: only they say how far a stopped run came. */
  holds(frame: SessionFrame): boolean {
    this.owed?.told.push(frame);
    return this.owed !== null && frame.type === 'execution_stopped';
  }

  /** The socket told something, or its read was drawn. */
  settle(): void {
    const heard = this.ports.heard();
    if (!heard) return;
    this.at = heard;
    const { ahead, owed } = this;
    if (!ahead || !owed || ahead.position.stream !== heard.stream || ahead.position.seq > heard.seq) return;
    this.ahead = null;
    this.owed = null;
    const { reading, position } = ahead;
    this.show(reading);
    for (const frame of owed.told) {
      const stamp = stampOf(frame);
      const inPlan = stamp !== null && stamp.stream === position.stream && stamp.seq <= position.seq;
      if (frame.type === 'execution_stopped') {
        if (!inPlan) this.ports.tell(frame);
        else this.ports.view.conversation.note('system', runNotice(frame, reading.run)!);
      } else if (!inPlan && frame.type !== 'notice') this.ports.view.run.receive(frame);
    }
  }

  /** Reads the plan, or what changed of it since the last reading. */
  async readPlan(): Promise<void> {
    const { chats, reading: held, wanted } = this;
    const answer = await this.ports.ask({ part: 'plan', ...(held ? { since: held.reading } : {}) });
    if (chats !== this.chats) return;
    if (!('part' in answer) || answer.part !== 'plan') {
      // The computer was changed for an older one since: its next chat says so, and it answers this whole.
      if ('plan' in answer && answer.plan) this.ports.showPlan(answer.plan as SurfacePlan);
      return;
    }
    const reading = readPlanPart(held, answer);
    if (!reading) {
      this.reading = null;
      if (held) await this.readPlan();
      return;
    }
    this.reading = reading;
    this.got = Math.max(this.got, wanted);
    if (!this.owed) { this.ports.showPlan(reading.plan); return; }
    if (answer.position.stream === this.owed.since.stream && answer.position.seq < this.owed.since.seq) { this.ports.wantPlan(); return; }
    this.ahead = { reading, position: answer.position };
    this.settle();
  }

  forget(): void {
    this.chat = null;
    this.reading = null;
    this.at = undefined;
    this.owed = null;
    this.ahead = null;
    this.shown = false;
    this.wanted = 0;
    this.got = 0;
    this.chats += 1;
  }

  /** The session as it looks now, for the next time it is opened, and how that is to be asked for; null while there is no whole chat. */
  remember(sessionId: string, goal: string): { text: string; ask: Record<string, string> } | null {
    if (!this.chat) return null;
    const { view: seen, open } = this.ports.view.conversation.kept;
    // What a turn under way has shown cannot be gone on from: its start is asked for again.
    const redraw = open || this.ports.unsure();
    const at = redraw ? undefined : this.at;
    const { reading } = this;
    const run = this.ports.view.run.current;
    const rows = reading && !this.owed ? planRows(reading.plan.tasks, reading.run.tasks) : null;
    const read = new Set(reading?.run.tasks);
    const told = this.owed?.told.filter(({ type }) => type === 'execution_stopped') ?? [];
    const memory: Memory = {
      v: 1, sessionId, goal, ...(at ? { position: at } : {}), chat: this.chat, view: seen,
      ...(reading && rows ? { plan: { reading: reading.reading, rows, plan: { ...reading.plan, tasks: undefined } as Omit<SurfacePlan, 'tasks'>, run: { ...reading.run, tasks: [] }, stale: this.wanted > this.got }, run: { ...run, tasks: run.tasks.map((task) => (read.has(task) ? task.id : task)) } } : {}),
      ...(told.length > 0 ? { told } : {}),
    };
    return { text: JSON.stringify(memory), ask: this.chatQuery(redraw) };
  }

  /** What {@link remember} kept of that session, held again; the goal it had, or null for words that are no such memory. */
  recall(sessionId: string, text: string): { goal: string; draw(): void } | null {
    const memory = memoryIn(text);
    if (memory?.sessionId !== sessionId) return null;
    this.forget();
    this.chat = memory.chat;
    this.at = memory.position;
    const { plan } = memory;
    this.reading = plan ? readPlanPart(null, { ok: true, part: 'plan', position: { stream: '', seq: 0 }, order: plan.rows.map(({ task }) => task.id), ...plan }) : null;
    // Its plan was not there yet: it is asked for again even if nothing else was said.
    if (!this.reading) this.owed = { since: memory.position ?? { stream: '', seq: 0 }, told: memory.told ?? [] };
    if (plan?.stale) this.wanted = 1;
    const { reading } = this;
    const read = new Map(reading?.run.tasks.map((task) => [task.id, task]));
    const run = memory.run && { ...memory.run, tasks: memory.run.tasks.flatMap((task) => (typeof task === 'string' ? read.get(task) ?? [] : task)) };
    return {
      goal: memory.goal,
      draw: () => {
        this.ports.view.conversation.restore(memory.view);
        if (reading) this.show({ ...reading, run: run ?? reading.run });
      },
    };
  }

  private show({ plan, run }: PlanReading): void {
    this.shown = true;
    this.ports.showPlan(plan);
    this.ports.view.run.adopt(run);
    this.ports.shown();
  }
}

function overlapOf({ conversationHistory: history = [] }: ConversationPart): string | undefined {
  if (history.length === 0) return undefined;
  let i = Math.max(0, history.length - OVERLAP);
  for (const last = Math.max(0, history.length - MOST_OVERLAP); i > last && !(history[i]!.role === 'user' && !history[i]!.kind); i--);
  return entryStart(history[i]!);
}

/** The conversation with a line where older messages were left on the computer. */
function withLine({ conversation, earlier }: HeldChat): ConversationPart {
  if (earlier === undefined) return conversation;
  const began = Date.parse(earlier);
  // Under a summary all that is older is left out, the line with it: there it stands at that moment itself.
  const condensed = conversation.conversationHistory?.[0]?.kind === 'compaction';
  const timestamp = condensed || Number.isNaN(began) ? earlier : new Date(began - 1).toISOString();
  return { ...conversation, researchLog: [{ id: EARLIER_LINE, type: 'system', content: EARLIER_WORDS, timestamp }, ...(conversation.researchLog ?? [])] };
}

/** The app hands back what the page gave it, so this reads only what is not one: a page of another build's, or nothing. */
function memoryIn(text: string): Memory | null {
  try {
    const memory = JSON.parse(text) as Memory | null;
    return memory?.v === 1 && Array.isArray(memory.view?.blocks) && memory.chat?.conversation ? memory : null;
  } catch {
    return null;
  }
}
