import type { AdoptSessionResponse, ConversationPart, DisplayBlock, PlanRow, SessionChatPart, SessionFrame, SessionPlanPart, SessionTaskPart, StreamStamp, SurfacePlan, SurfaceTask } from '@ordewell/core';
import { condensedInto, entryStart, fillTask, fromTranscript, joinConversation, planRows, readPlanPart, runNotice, stampOf, walkPlan, type ConversationView, type PlanReading } from '@ordewell/core/plan-utils';
import type { SavedConversation } from './ConversationViewHost';
import type { DaemonSessionState } from './DaemonStream';
import type { DaemonRouteParams } from './daemonTransport';
import type { SessionView } from './SessionView';
import type { ReadingBack } from '../shared/readingBack';

/** What `sessions.load` may answer one that asks for a part: a computer older than the parts answers the whole session. */
export type PartAnswer = AdoptSessionResponse | SessionChatPart | SessionPlanPart | SessionTaskPart;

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
  /** What {@link SessionParts.back} or {@link SessionParts.taskRead} say is another. */
  moved(): void;
}

/** Whether a task's long fields, which the list came without, are on their way or did not come. */
export type TaskRead = 'loading' | 'lost';

/**
 * How far behind the newest entry a client holds the next part begins, and how
 * much further to the person's own message before that: what a turn wrote late
 * stands among the entries before its end, never far behind them.
 */
const OVERLAP = 10;
const MOST_OVERLAP = 40;
/** Tasks kept whole for going back to. */
const MOST_OPENED = 5;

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
  /** The tasks opened last, as they were read. */
  opened?: [string, Pick<Opened, 'asked' | 'long' | 'task'>][];
}

/** The newest of the conversation, which the next read of the chat is joined to. */
interface HeldChat {
  conversation: ConversationPart;
  earlier?: string;
}

/** What was read of it further back, as it is drawn: nothing older than the chat changes any more. */
interface Pages {
  blocks: readonly DisplayBlock[];
  earlier?: string;
}

/** A task's long fields as they were read, for the row that was held then and for the one they say they are of. */
interface Opened {
  asked: string;
  long?: string;
  task: SurfaceTask;
  filled?: { from: SurfaceTask; task: SurfaceTask };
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
  private pages: Pages | null = null;
  private paging: 'idle' | 'loading' | 'failed' | 'elsewhere' = 'idle';
  /** Counts conversations that did not follow on from the one held, so a page asked of one is not laid before another. */
  private lines = 0;
  /** By the plan's own task: a subtask is read with the one that holds it. */
  private readonly opened = new Map<string, Opened>();
  private readonly opening = new Map<string, TaskRead>();
  /** The task on screen: what changes of it is read as it changes. */
  private looking: string | undefined;
  /** Counts sessions: a task's read is of the plan, whatever becomes of the conversation meanwhile. */
  private sessions = 0;
  /** The daemon the chat was read from last. */
  private stream: string | undefined;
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

  /** Whether the plan, and how its tasks stand, is still to be read for what the chat was read with. */
  get owes(): boolean {
    return this.owed !== null || this.wanted > this.got;
  }

  /** The moment all that is on screen goes back to, while older messages are on the computer. */
  private get earlier(): string | undefined {
    return this.pages ? this.pages.earlier : this.chat?.earlier;
  }

  get back(): ReadingBack | undefined {
    if (this.earlier === undefined) return this.pages ? 'start' : undefined;
    return this.paging === 'idle' ? 'more' : this.paging;
  }

  /** Reads the messages before the oldest on screen, a page of them; one at a time. */
  async readOlder(): Promise<void> {
    const { earlier: before, lines } = this;
    if (before === undefined || this.paging === 'loading' || this.paging === 'elsewhere') return;
    this.go('loading');
    let answer: PartAnswer | null = null;
    try {
      answer = await this.ports.ask({ part: 'chat', before });
    } catch {
      // Said where the page would be, which offers it again.
    }
    if (lines !== this.lines) return;
    if (!answer) { this.go('failed'); return; }
    // A computer that has no pages answers its newest part again, or the whole session.
    if (!('part' in answer) || answer.part !== 'chat' || answer.before !== before) { this.go('elsewhere'); return; }
    const { conversationHistory, researchLog } = answer.conversation ?? {};
    const { blocks } = fromTranscript(conversationHistory, researchLog, undefined, [], `${before}/`);
    this.pages = { blocks: [...blocks, ...(this.pages?.blocks ?? [])], ...(answer.earlier === undefined ? {} : { earlier: answer.earlier }) };
    this.ports.view.conversation.prepend(blocks);
    this.go('idle');
  }

  private go(paging: SessionParts['paging']): void {
    this.paging = paging;
    this.ports.moved();
  }

  /** Whether a task on screen lacks its long fields; undefined once it was read, though newer ones may be on their way. Newer ones that did not come are said: what is held is out of date. */
  taskRead(taskId: string): TaskRead | undefined {
    const id = this.holderOf(taskId);
    if (id === undefined || this.reading?.long?.[id] === undefined || this.fits(id)) return undefined;
    const how = this.opening.get(id);
    return this.opened.has(id) && how !== 'lost' ? undefined : how ?? 'loading';
  }

  /** The task a person opened, which is read whole for as long as they are on it. */
  lookAt(taskId: string | undefined): void {
    this.looking = taskId;
    this.readLooked();
  }

  private readLooked(): void {
    if (this.looking !== undefined) void this.readTask(this.looking);
  }

  private async readTask(taskId: string): Promise<void> {
    const id = this.holderOf(taskId);
    const asked = id === undefined ? undefined : this.reading?.long?.[id];
    if (id === undefined || asked === undefined || this.fits(id) || this.opening.get(id) === 'loading') return;
    this.opening.set(id, 'loading');
    this.ports.moved();
    const { sessions } = this;
    let answer: PartAnswer | null = null;
    try {
      answer = await this.ports.ask({ part: 'task', task: id });
    } catch {
      // Said in the task, which offers it again.
    }
    if (sessions !== this.sessions) return;
    this.opening.delete(id);
    if (!answer || !('part' in answer) || answer.part !== 'task' || !answer.task) {
      this.opening.set(id, 'lost');
      this.ports.moved();
      return;
    }
    this.opened.delete(id);
    this.opened.set(id, { asked, task: answer.task, ...(answer.long === undefined ? {} : { long: answer.long }) });
    // It changed again while it was read.
    if (!this.fits(id)) { await this.readTask(id); return; }
    // A plan that is still to be read shows it, and may be newer than the one held.
    if (this.reading && !this.owed && this.wanted <= this.got) this.ports.showPlan(this.filled(this.reading.plan));
    this.ports.moved();
  }

  private holderOf(taskId: string): string | undefined {
    return this.reading?.plan.tasks.find((task) => [...walkPlan([task])].some((placed) => placed.task.id === taskId))?.id;
  }

  private fits(id: string): boolean {
    const now = this.reading?.long?.[id];
    const opened = this.opened.get(id);
    return opened !== undefined && (now === opened.long || now === opened.asked);
  }

  /** The plan with the long fields of the tasks that were opened, as they were read last. */
  private filled(plan: SurfacePlan): SurfacePlan {
    if (this.opened.size === 0) return plan;
    return {
      ...plan,
      tasks: plan.tasks.map((task) => {
        const opened = this.opened.get(task.id);
        if (!opened || this.reading?.long?.[task.id] === undefined) return task;
        if (opened.filled?.from !== task) opened.filled = { from: task, task: fillTask(task, opened.task) };
        return opened.filled.task;
      }),
    };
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
    // There is a way to the computer again: what did not come over the last one is asked for as if it never was.
    if (this.paging === 'failed' || (this.paging === 'elsewhere' && position.stream !== this.stream)) this.paging = 'idle';
    this.stream = position.stream;
    for (const [id, how] of this.opening) if (how === 'lost') this.opening.delete(id);
    this.readLooked();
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
    if (!joined) {
      this.pages = null;
      this.paging = 'idle';
      this.lines += 1;
    }
    const earlier = joined ? this.chat!.earlier : answer.earlier;
    this.chat = { conversation: joined ? joinConversation(this.chat!.conversation, part, answer.joins!) : part, ...(earlier !== undefined ? { earlier } : {}) };
    this.owed = { since: position, told: [] };
    this.ports.wantPlan();
    return {
      conversation: { ...this.drawn(this.chat), ...(answer.trimmedAt ? { trimmedAt: answer.trimmedAt } : {}) },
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
    const answer = await this.ports.ask({ part: 'plan', light: '1', ...(held ? { since: held.reading } : {}) });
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
    this.readLooked();
    if (!this.owed) { this.ports.showPlan(this.filled(reading.plan)); return; }
    if (answer.position.stream === this.owed.since.stream && answer.position.seq < this.owed.since.seq) { this.ports.wantPlan(); return; }
    this.ahead = { reading, position: answer.position };
    this.settle();
  }

  forget(): void {
    this.chat = null;
    this.pages = null;
    this.paging = 'idle';
    this.lines += 1;
    this.sessions += 1;
    this.stream = undefined;
    this.opened.clear();
    this.opening.clear();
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
    const { view, open } = this.ports.view.conversation.kept;
    // It opens at its end again, and what was read further back is a scroll away.
    const back = new Set(this.pages?.blocks.map(({ id }) => id));
    const seen = back.size > 0 ? { ...view, blocks: view.blocks.filter(({ id }) => !back.has(id)) } : view;
    // What a turn under way has shown cannot be gone on from: its start is asked for again.
    const redraw = open || this.ports.unsure();
    const at = redraw ? undefined : this.at;
    const { reading } = this;
    const run = this.ports.view.run.current;
    const rows = reading && !this.owed ? planRows(reading.plan.tasks, reading.run.tasks)?.map((row) => { const long = reading.long?.[row.task.id]; return long === undefined ? row : { ...row, long }; }) : null;
    const read = new Set(reading?.run.tasks);
    const told = this.owed?.told.filter(({ type }) => type === 'execution_stopped') ?? [];
    const memory: Memory = {
      v: 1, sessionId, goal, ...(at ? { position: at } : {}), chat: this.chat, view: seen,
      ...(reading && rows ? { plan: { reading: reading.reading, rows, plan: { ...reading.plan, tasks: undefined } as Omit<SurfacePlan, 'tasks'>, run: { ...reading.run, tasks: [] }, stale: this.wanted > this.got }, run: { ...run, tasks: run.tasks.map((task) => (read.has(task) ? task.id : task)) } } : {}),
      ...(told.length > 0 ? { told } : {}),
      ...(this.opened.size > 0 ? { opened: [...this.opened].slice(-MOST_OPENED).map(([id, { asked, long, task }]) => [id, { asked, task, ...(long === undefined ? {} : { long }) }]) } : {}),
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
    this.stream = memory.position?.stream;
    for (const [id, opened] of memory.opened ?? []) this.opened.set(id, opened);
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

  /** The conversation held, under what was read before it. The entry it was condensed into comes with the last page, above everything. */
  private drawn({ conversation, earlier }: HeldChat): SavedConversation {
    const { conversationHistory: history } = conversation;
    return {
      ...conversation,
      ...(earlier !== undefined && condensedInto(history?.[0]) ? { conversationHistory: history!.slice(1) } : {}),
      ...(this.pages ? { older: this.pages.blocks } : {}),
    };
  }

  private show({ plan, run }: PlanReading): void {
    this.shown = true;
    this.ports.showPlan(this.filled(plan));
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

/** The app hands back what the page gave it, so this reads only what is not one: a page of another build's, or nothing. */
function memoryIn(text: string): Memory | null {
  try {
    const memory = JSON.parse(text) as Memory | null;
    return memory?.v === 1 && Array.isArray(memory.view?.blocks) && memory.chat?.conversation ? memory : null;
  } catch {
    return null;
  }
}
