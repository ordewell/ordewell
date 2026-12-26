import { createHash } from 'node:crypto';
import type { Attachment, ModelsResponse, SerializedConversationMessage } from '@ordewell/core';
import type { DemoCue, DemoPlan, DemoRecording, DemoSession, DemoTask } from '../demo/recording';

/*
 * The demo's player as the tests run it: `DemoComputer.swift` in TypeScript,
 * step for step, since the page is tested here and the app is not. One trace
 * holds the two together (`demoTrace.test.ts`).
 */

type Json = Record<string, unknown>;
type Answer = { status: number; body: string };
type Listener = (frame: string) => void;

/** How many messages of a conversation are read at once. */
const PAGE = 8;
/** Seconds: before a planner's first word, between its pieces, and before a task answers words sent to it. */
const THINKS = 0.8;
const PIECE = 0.12;
const REPLIES = 1.5;
const STREAM = 'demo';

/** A plan's socket: the session's own, or a subplanner's. */
interface Socket {
  seq: number;
  listeners: Set<Listener>;
  turn?: { id: string; frames: Json[]; stopped: boolean };
  /** Turns take turns. */
  last: Promise<void>;
}

interface Live {
  data: DemoSession;
  updatedAt: string;
  sockets: Map<string, Socket>;
  answers: Map<string, { option: string; note: string }>;
  waiting: Map<string, () => void>;
  note: string;
  playing: boolean;
  /** What the goal was sent with. */
  files?: Attachment[];
}

const json = (status: number, body: unknown): Answer => ({ status, body: JSON.stringify(body) });
const ok = (body: unknown = { ok: true }): Answer => json(200, body);
const refuse = (error: string): Answer => json(409, { error });
const sleep = (seconds: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, seconds * 1000); });
const isOver = ({ status }: DemoTask): boolean => status === 'completed' || status === 'skipped';

export class DemoComputer {
  private readonly startedAt = Date.now();
  private readonly sessions = new Map<string, Live>();
  private readonly settings: Json;
  private readonly runners: Json;
  private count = 0;

  constructor(private readonly recording: DemoRecording) {
    this.settings = structuredClone(recording.settings) as unknown as Json;
    this.runners = structuredClone(recording.runners) as unknown as Json;
    for (const session of recording.sessions) this.add(this.fill(session, {}));
  }

  async call(method: string, target: string, body?: string): Promise<Answer> {
    const [path = '', search = ''] = target.split('?');
    const query = new URLSearchParams(search);
    const said = body ? JSON.parse(body) as Json : {};
    const route = `${method} ${path}`;
    const fixed = this.recording.fixed[route];
    if (fixed) return ok(fixed);
    const parts = path.split('/').slice(2).map(decodeURIComponent);
    const [area, id = ''] = parts;
    switch (route) {
      case 'GET /api/workspaces': return ok({ workspaces: this.recording.projects });
      case 'GET /api/workspaces/projects': return ok({ projects: this.recording.projects.map((path) => ({ path, lastUsedAt: this.iso(this.startedAt) })) });
      case 'GET /api/sessions': return ok([...this.sessions.values()].filter(({ data }) => data.workspace === query.get('workspace')).map((live) => this.row(live)));
      case 'GET /api/settings': return ok(this.settings);
      case 'PATCH /api/settings': return ok(this.change(said));
      case 'GET /api/runners': return ok(this.runners);
    }
    if (area === 'runners') return this.runner(method, id, said);
    if (route === `POST /api/plans/${id}/converse/start`) return this.start(id, query.get('workspace') ?? '', said);
    const live = this.sessions.get(id);
    if (!live) return json(404, { error: 'This session is not part of the demo.', code: 'session_not_found' });
    const rest = `${method} ${parts.slice(2).join('/')}`;
    return area === 'sessions' ? this.session(live, rest, parts.slice(2), query, said) : this.plan(live, rest, parts.slice(2), query, said);
  }

  /** Follows a session's socket, or a subplanner's; returns the way to stop. */
  follow(target: string, listener: Listener): () => void {
    const [, , , id = '', , child = ''] = target.split('?')[0]!.split('/').map(decodeURIComponent);
    const live = this.sessions.get(id);
    // One still to be started has nothing to tell yet, and is told of from its start on.
    if (!live) {
      const early = this.early.get(id) ?? new Set();
      this.early.set(id, early.add(listener));
      return () => { early.delete(listener); this.sessions.get(id)?.sockets.get('')?.listeners.delete(listener); };
    }
    const socket = this.socket(live, child);
    socket.listeners.add(listener);
    listener(JSON.stringify({ type: 'connected', sessionId: child || id, stream: STREAM, seq: socket.seq }));
    if (!child) {
      listener(JSON.stringify(this.tree(live)));
      this.play(live);
    }
    return () => { socket.listeners.delete(listener); };
  }

  private readonly early = new Map<string, Set<Listener>>();

  // MARK: what is asked

  private session(live: Live, rest: string, parts: string[], query: URLSearchParams, said: Json): Answer | Promise<Answer> {
    const { data } = live;
    if (rest === 'POST load') return ok(this.load(live, query));
    if (rest === 'GET ') return ok({ meta: this.row(live), plan: this.planOf(live, true), run: this.runOf(live), position: this.position(live, '') });
    if (rest === 'POST open') return ok();
    if (rest === 'POST attachments') return ok(this.keep(said));
    if (rest === 'DELETE attachments') { this.held.clear(); return ok({ plan: this.planOf(live, true) }); }
    if (parts[0] === 'attachments' && rest.startsWith('GET ')) {
      // The app draws it small itself, so the whole does for both.
      const file = this.held.get(parts[1] ?? '');
      return file ? ok(file) : json(404, { error: 'This file is not part of the demo.', code: 'attachment_missing' });
    }
    if (rest === 'GET children') return ok({ children: data.children.map(({ entry }) => entry) });
    if (rest === 'GET tree') return ok(this.overview(live));
    if (parts[0] === 'tasks' && rest.startsWith('GET ')) return ok(this.log(live, '', parts.slice(1)));
    if (parts[0] !== 'children') return refuse(this.recording.words.cannot);
    const [, childId = '', ...below] = parts;
    const child = data.children.find(({ entry }) => entry.sessionId === childId);
    if (!child) return json(404, { error: 'This subplanner is not part of the demo.', code: 'session_not_found' });
    const asked = `${rest.split(' ')[0]} ${below.join('/')}`;
    if (asked === 'GET ') {
      const socket = this.socket(live, childId);
      return ok({
        child: child.entry, goal: this.taskOf(live, child.entry.taskId ?? '')?.goal, row: this.treeRow(live, childId), run: { ...data.run, tasks: child.tasks, runMerge: null, handoff: null, mergeResult: null, escalations: [] },
        plan: { ...data.plan, tasks: child.tasks, conversationHistory: child.said }, ...turnOf(socket), position: this.position(live, childId),
      });
    }
    if (asked === 'POST message') {
      if (child.entry.state === 'ended') return refuse('This subplanner is done, so it reads no more messages.');
      this.speak(live, childId, { to: String(said.message), text: this.recording.words.subplanner });
      return ok({ status: 'woken' });
    }
    const [, taskId = '', what] = below;
    if (what === 'log') return ok(this.log(live, `${childId}/`, below.slice(1)));
    if (what === 'diff') return ok(this.diff(live, `${childId}/${taskId}`, query));
    if (what === 'message') return this.tellTask(live, `${childId}/${taskId}`, String(said.message));
    return refuse(what === 'stop' ? this.recording.words.cannotBy.stop! : this.recording.words.cannot);
  }

  private plan(live: Live, rest: string, parts: string[], query: URLSearchParams, said: Json): Answer | Promise<Answer> {
    const { words } = this.recording;
    const { data } = live;
    const text = String(said.message ?? '');
    switch (rest) {
      case 'POST converse/message':
      case 'POST converse/message/now':
        this.speak(live, '', { to: text, text: words.chat, files: said.attachments as Attachment[] | undefined });
        return ok({ plan: this.planOf(live, true) });
      case 'POST converse/queue':
        this.speak(live, '', { to: text, text: words.chat, files: said.attachments as Attachment[] | undefined });
        return ok({});
      case 'POST planning/stop': {
        const { turn } = this.socket(live, '');
        if (turn) turn.stopped = true;
        return ok({ cancelled: turn !== undefined });
      }
      case 'POST execute':
        if (data.plan.status !== 'draft' || data.tasks.length === 0) return refuse(words.cannot);
        this.settle(live, 'run', 'run', '');
        return ok({ status: 'running', message: '' });
      case 'POST escalations/answer': return this.answer(live, String(said.id), String(said.option), String(said.note ?? ''));
      case 'POST execute-command': return this.command(live, said);
      case 'POST isolation/merge': return this.merge(live);
      case 'POST conversation/compact':
        this.speak(live, '', { to: '/compact', text: words.compact });
        return ok({ plan: this.planOf(live, true) });
    }
    const [, taskId = '', what] = parts;
    if (parts[0] !== 'tasks') return refuse(words.cannot);
    if (what === 'message') return this.tellTask(live, taskId, text);
    if (what === 'diff') return ok(this.diff(live, taskId, query));
    if (what === 'merge-gate') return ok({ mergeGate: [] });
    if (what === 'card-edit') return this.edit(live, taskId, said);
    return refuse(words.cannot);
  }

  private command(live: Live, said: Json): Answer | Promise<Answer> {
    const { words } = this.recording;
    const task = String(said.task ?? '');
    switch (said.command) {
      case 'message_task': return this.tellTask(live, task, String(said.text));
      case 'answer_approval': {
        const asked = live.data.asks.find(({ approval }) => approval !== undefined && approval === said.approval);
        return this.answer(live, asked?.id ?? '', String(said.answer), String(said.note ?? ''));
      }
      case 'merge_all': return this.merge(live);
      case 'stop_run':
      case 'stop_task':
      case 'interrupt_task': return refuse(words.cannotBy.stop!);
      default: return refuse(words.cannot);
    }
  }

  private start(id: string, workspace: string, { goal, attachments }: Json): Answer {
    if (this.sessions.has(id)) return json(409, { error: 'This session has started already.', code: 'session_exists' });
    const now = this.iso(Date.now());
    const live = this.add({ ...this.fill(this.recording.started, { goal: String(goal), now }), id, workspace, goal: String(goal) });
    live.updatedAt = now;
    const socket = this.socket(live, '');
    for (const listener of this.early.get(id) ?? []) socket.listeners.add(listener);
    live.files = attachments as Attachment[] | undefined;
    this.play(live);
    return ok({ plan: this.planOf(live, true) });
  }

  private runner(method: string, id: string, said: Json): Answer {
    if (method === 'PUT') for (const runner of this.runners.runners as Json[]) if (runner.id === id) runner.enabled = said.enabled === true;
    return ok();
  }

  private change(said: Json): Json {
    const { settings } = this;
    const env = (said.env ?? {}) as Record<string, string>;
    if (env.AI_PROVIDER) {
      settings.aiProvider = env.AI_PROVIDER;
      settings.orchestratorModel = this.firstModel(env.AI_PROVIDER)?.modelId ?? '';
    }
    if (env.ORDEWELL_MAX_PARALLEL) settings.maxParallel = Number(env.ORDEWELL_MAX_PARALLEL);
    for (const key of ['orchestratorModel', 'plannerThinkingEffort', 'autonomousMode']) if (said[key] !== undefined) settings[key] = said[key];
    settings.run = { ...settings.run as Json, ...said.run as Json | undefined };
    return settings;
  }

  /** What was added in the demo, by its hash, as it is read back. */
  private readonly held = new Map<string, Json>();

  private keep({ name, mime, data }: Json): Attachment {
    this.count += 1;
    const facts = { name: String(name), mime: mime as Attachment['mime'], bytes: Math.floor(String(data).length * 3 / 4), kind: mime === 'application/pdf' ? 'pdf' as const : 'image' as const };
    const sha256 = createHash('sha256').update(Buffer.from(String(data), 'base64')).digest('hex');
    this.held.set(sha256, { ...facts, data });
    return { id: `file-${this.count}`, sha256, ...facts };
  }

  private edit(live: Live, id: string, said: Json): Answer {
    const first = this.firstModel(String(said.runner));
    if (said.kind === 'runner' && first) this.apply(live, { tasks: { [id]: { assignedRunner: String(said.runner) as DemoTask['assignedRunner'], assignedModel: { modelId: first.modelId, modelLabel: first.modelLabel } } } });
    else if (said.kind === 'model') this.apply(live, { tasks: { [id]: { assignedModel: said.assignment as DemoTask['assignedModel'] } } });
    else return refuse(this.recording.words.cannot);
    return ok();
  }

  private firstModel(runner: string): ModelsResponse['models'][number] | undefined {
    return (this.recording.fixed['GET /api/models'] as ModelsResponse).modelsByRunner[runner]?.[0];
  }

  private merge(live: Live): Answer {
    if (!live.data.run.handoff) return ok({ outcome: 'nothing', message: 'Nothing is left to merge.' });
    live.data.run.handoff = null;
    live.data.run.mergeResult = { outcome: 'merged' };
    this.tell(live, '', { type: 'isolation_merge', result: { outcome: 'merged' } });
    return ok({ outcome: 'merged' });
  }

  // MARK: what a person says

  private answer(live: Live, id: string, option: string, note: string): Answer {
    const asked = live.data.asks.find((ask) => ask.id === id);
    if (!asked || !asked.options.some((offered) => offered.id === option)) return refuse('That was answered already.');
    this.settle(live, id, option, note);
    return ok({ ok: true, message: '' });
  }

  private settle(live: Live, id: string, option: string, note: string): void {
    const waited = live.data.asks.some((ask) => ask.id === id);
    live.data.asks = live.data.asks.filter((ask) => ask.id !== id);
    live.answers.set(id, { option, note });
    if (note) live.note = note;
    if (waited) this.tell(live, '', this.status(live));
    live.waiting.get(id)?.();
    live.waiting.delete(id);
  }

  /** A task that asks takes the words as its answer; any other reads them and says that this is a demo. */
  private tellTask(live: Live, key: string, text: string): Answer {
    const asked = live.data.asks.find(({ kind, task }) => kind === 'input' && task?.id === key);
    if (asked) return this.answer(live, asked.id, 'reply', text);
    this.count += 1;
    const works = this.taskOf(live, key)?.status === 'in_progress';
    this.write(live, key, [works ? { type: 'message_delivered', messageId: `m${this.count}`, text } : { type: 'turn_start', message: text, startedAt: this.iso(Date.now()) }]);
    void sleep(REPLIES).then(() => this.write(live, key, [{ type: 'text', text: this.recording.words.task }, ...(works ? [] : [{ type: 'turn_end', reason: 'completed' }])]));
    return ok({ ok: true, message: '', status: 'delivered' });
  }

  /** One turn of a planner: what it is told, then its words a few at a time, then its reply as it is kept. */
  private speak(live: Live, child: string, { to, about, text, files }: { to?: string; about?: string; text: string; files?: readonly Attachment[] }): void {
    const socket = this.socket(live, child);
    const attachments = files?.length ? files.map(({ name, kind, sha256 }) => ({ name, kind, sha256 })) : undefined;
    socket.last = socket.last.then(async () => {
      this.count += 1;
      const turn = { id: `turn-${this.count}`, frames: [] as Json[], stopped: false };
      const startedAt = this.iso(Date.now());
      socket.turn = turn;
      const say = (frame: Json): void => { turn.frames.push(frame); this.tell(live, child, frame); };
      say({ type: 'planner_turn_started', turnId: turn.id, startedAt, ...(to !== undefined ? { prompt: to } : {}), ...(about !== undefined ? { wakeUps: [about] } : {}), ...(attachments ? { attachments } : {}) });
      await sleep(THINKS);
      let told = '';
      for (const piece of text.match(/\S+\s*(?:\S+\s*){0,3}/g) ?? []) {
        if (turn.stopped) break;
        told += piece;
        say({ type: 'planner_text_delta', turnId: turn.id, segmentId: 'reply', text: piece });
        await sleep(PIECE);
      }
      const kept: SerializedConversationMessage[] = [];
      if (to !== undefined) kept.push({ role: 'user', content: to, timestamp: startedAt });
      if (about !== undefined) kept.push({ role: 'user', kind: 'wake_up', content: about, timestamp: startedAt });
      const timestamp = this.iso(Date.now());
      if (told) kept.push({ role: 'assistant', content: told, timestamp });
      this.planAt(live, child).said.push(...kept);
      socket.turn = undefined;
      live.updatedAt = timestamp;
      if (told) this.tell(live, child, { type: 'planner_message', turnId: turn.id, content: told, timestamp });
      this.tell(live, child, { type: 'planner_turn_ended', turnId: turn.id, outcome: turn.stopped ? 'stopped' : 'message' });
    });
  }

  // MARK: what happens

  private play(live: Live): void {
    if (live.playing) return;
    live.playing = true;
    void (async () => {
      for (const cue of live.data.cues) {
        if (cue.once !== undefined && !live.answers.has(cue.once)) await new Promise<void>((resolve) => { live.waiting.set(cue.once!, resolve); });
        if (cue.if !== undefined && live.answers.get(cue.once ?? '')?.option !== cue.if) continue;
        if (cue.after > 0) await sleep(cue.after);
        this.apply(live, this.fill(cue, { note: live.note, now: this.iso(Date.now()) }));
      }
    })();
  }

  private apply(live: Live, cue: Omit<DemoCue, 'after'>): void {
    const { data } = live;
    live.updatedAt = this.iso(Date.now());
    const { tasks: whole, ...plan } = cue.plan ?? {};
    Object.assign(data.plan, plan);
    if (whole) data.tasks = whole;
    Object.assign(data.run, cue.run);
    for (const frame of cue.tells ?? []) this.tell(live, '', frame as unknown as Json);
    for (const [key, events] of inOrder(cue.logs)) this.write(live, key, events as unknown as Json[]);
    const moved = new Set<string>();
    for (const [key, change] of inOrder(cue.tasks)) {
      const task = this.taskOf(live, key) as unknown as Json | undefined;
      if (!task) continue;
      moved.add(key.includes('/') ? key.slice(0, key.indexOf('/')) : '');
      for (const [field, value] of Object.entries(change)) if (value === null) delete task[field]; else task[field] = value;
    }
    if (cue.asks) data.asks.push(cue.asks);
    if (moved.has('') || whole || cue.run || cue.plan || cue.asks) this.tell(live, '', this.status(live));
    if (cue.run?.handoff) this.tell(live, '', { type: 'isolation_handoff', ...cue.run.handoff });
    // Which has the plan read again: what a task handed over is in the plan alone.
    if (moved.has('') || cue.plan) this.tell(live, '', { type: 'task_updated', taskId: data.tasks[0]?.id ?? '', changes: {} });
    for (const child of moved) if (child) this.tell(live, child, { type: 'status_update', tasks: this.planAt(live, child).tasks });
    for (const [id, change] of Object.entries(cue.children ?? {})) Object.assign(data.children.find(({ entry }) => entry.sessionId === id)?.entry ?? {}, change);
    if (cue.children) for (const listener of this.socket(live, '').listeners) listener(JSON.stringify(this.tree(live)));
    if (cue.says) this.speak(live, cue.says.child ?? '', { ...cue.says, ...(live.files && cue.says.to !== undefined ? { files: live.files } : {}) });
  }

  private write(live: Live, key: string, events: Json[]): void {
    const { logs } = live.data;
    logs[key] = [...logs[key] ?? [], ...events as unknown as DemoSession['logs'][string]];
    const cut = key.indexOf('/');
    this.tell(live, cut < 0 ? '' : key.slice(0, cut), { type: 'task_log', taskId: key.slice(cut + 1), attempt: 1, events });
  }

  private tell(live: Live, child: string, frame: Json): void {
    const socket = this.socket(live, child);
    socket.seq += 1;
    const text = JSON.stringify({ ...frame, stream: STREAM, seq: socket.seq });
    for (const listener of [...socket.listeners]) listener(text);
  }

  // MARK: what is read

  private load(live: Live, query: URLSearchParams): Json {
    const { data } = live;
    const socket = this.socket(live, '');
    const position = this.position(live, '');
    const head = { ok: true, goal: data.goal, position };
    switch (query.get('part')) {
      case 'chat': {
        if (query.get('since') === `${STREAM}.${socket.seq}`) return { ...head, part: 'chat', unchanged: true };
        const before = query.get('before');
        const older = before === null ? data.said : data.said.filter(({ timestamp }) => timestamp < before);
        const page = older.slice(-PAGE);
        const part = { ...head, part: 'chat', conversation: { conversationHistory: page }, ...(page.length < older.length ? { earlier: page[0]!.timestamp } : {}) };
        if (before !== null) return { ...part, before };
        return { ...part, ...turnOf(socket), approvals: [], run: { activity: data.run.activity, escalations: data.asks }, progress: { done: data.tasks.filter(isOver).length, total: data.tasks.length } };
      }
      case 'plan': {
        const { tasks, ...run } = this.runOf(live);
        return { ok: true, part: 'plan', position, reading: `${STREAM}.${socket.seq}`, order: data.tasks.map(({ id }) => id), rows: data.tasks.map((task) => ({ task })), plan: data.plan, run, runTasks: tasks };
      }
      case 'task': return { ok: true, part: 'task', position, task: data.tasks.find(({ id }) => id === query.get('task')) };
      default: return { ...head, plan: this.planOf(live, true), run: this.runOf(live), ...turnOf(socket) };
    }
  }

  private log(live: Live, prefix: string, [taskId = '', , attempt]: string[]): Json {
    const events = live.data.logs[`${prefix}${taskId}`];
    const position = this.position(live, prefix.slice(0, -1));
    return attempt === undefined ? { attempts: events ? [1] : [], position } : { attempt: 1, events: events ?? [], position };
  }

  private diff(live: Live, key: string, query: URLSearchParams): Json {
    const files = live.data.changes[key] ?? [];
    // What a task changes is there once it is done, as its cue says.
    const shown = this.taskOf(live, key)?.status === 'completed' ? files : [];
    const path = query.get('path');
    const file = shown.find((one) => one.path === path);
    if (path !== null) return { available: true, text: file ? `[repo .] ${file.path}\n${file.patch}` : '' };
    return { available: true, text: shown.map((one) => `[repo .] ${one.path}: +${one.added} -${one.removed}`).join('\n') };
  }

  private row(live: Live): Json {
    const { data } = live;
    const { tasks, asks } = data;
    const settled = tasks.length > 0 && tasks.every(isOver);
    return {
      id: data.id, goal: data.goal, runners: data.plan.runners, taskCount: tasks.length, status: data.plan.status === 'approved' && settled ? 'completed' : data.plan.status,
      createdAt: data.plan.generatedAt, updatedAt: live.updatedAt,
      ...(data.run.activity?.running ? { run: { live: true, done: tasks.filter(isOver).length, total: tasks.length } } : {}),
      ...(live.sockets.get('')?.turn ? { planner: { live: true } } : {}),
      ...(asks.length > 0 ? { needsYou: { count: asks.length } } : {}),
    };
  }

  private planOf({ data }: Live, whole: boolean): Json {
    return { ...data.plan, tasks: data.tasks, ...(whole ? { conversationHistory: data.said } : {}) };
  }

  private runOf({ data }: Live): Json & { tasks: DemoTask[] } {
    return { ...data.run, tasks: data.tasks, escalations: data.asks };
  }

  private status({ data }: Live): Json {
    return { type: 'status_update', tasks: data.tasks, ...(data.run.activity ? { activity: data.run.activity } : {}), escalations: data.asks };
  }

  private tree({ data }: Live): Json {
    return { type: 'child_tree', sessionId: data.id, children: data.children.map(({ entry }) => entry) };
  }

  private treeRow(live: Live, childId: string): Json {
    const child = live.data.children.find(({ entry }) => entry.sessionId === childId)!;
    const { entry, tasks } = child;
    const count = (...statuses: string[]): number => tasks.filter(({ status }) => statuses.includes(status)).length;
    const holder = this.taskOf(live, entry.taskId ?? '');
    return {
      sessionId: entry.sessionId, node: entry.node, parent: entry.parent, depth: entry.depth, taskId: entry.taskId, task: `#${holder?.order}`, title: entry.title, goal: entry.title, state: entry.state, status: holder?.status,
      tasks: { completed: count('completed'), running: count('in_progress'), waiting: count('awaiting_user'), pending: count('pending'), failed: count('failed'), skipped: count('skipped') }, below: 0,
    };
  }

  private overview(live: Live): Json {
    const plans = live.data.children.map(({ entry }) => this.treeRow(live, entry.sessionId));
    const inState = (state: string): number => plans.filter((plan) => plan.state === state).length;
    return { plans, from: 1, total: plans.length, states: { working: inState('working'), parked: inState('parked'), ended: inState('ended') } };
  }

  // MARK: the state

  private add(data: DemoSession): Live {
    const live: Live = { data, updatedAt: this.iso(this.startedAt + data.at * 60_000), sockets: new Map(), answers: new Map(), waiting: new Map(), note: '', playing: false };
    this.sessions.set(data.id, live);
    return live;
  }

  private planAt({ data }: Live, child: string): DemoPlan {
    return child === '' ? data : data.children.find(({ entry }) => entry.sessionId === child)!;
  }

  private taskOf(live: Live, key: string): DemoTask | undefined {
    const cut = key.indexOf('/');
    return this.planAt(live, cut < 0 ? '' : key.slice(0, cut)).tasks.find(({ id }) => id === key.slice(cut + 1));
  }

  private socket(live: Live, child: string): Socket {
    let socket = live.sockets.get(child);
    if (!socket) live.sockets.set(child, socket = { seq: 0, listeners: new Set(), last: Promise.resolve() });
    return socket;
  }

  private position(live: Live, child: string): { stream: string; seq: number } {
    return { stream: STREAM, seq: this.socket(live, child).seq };
  }

  private iso(ms: number): string {
    return new Date(ms).toISOString();
  }

  /** The recording's own words filled in: a moment alone in its string, and `{now}`, `{goal}` and `{note}` in any. */
  private fill<T>(value: T, words: Record<string, string>): T {
    if (typeof value === 'string') {
      const minutes = /^\{(-?\d+)\}$/.exec(value)?.[1];
      if (minutes !== undefined) return this.iso(this.startedAt + Number(minutes) * 60_000) as T;
      return value.replace(/\{(now|goal|note)\}/g, (as, name: string) => words[name] ?? as) as T;
    }
    if (Array.isArray(value)) return value.map((one) => this.fill<unknown>(one, words)) as T;
    if (typeof value === 'object' && value !== null) return Object.fromEntries(Object.entries(value).map(([key, one]) => [key, this.fill<unknown>(one, words)])) as T;
    return value;
  }
}

/** By name, since the app's JSON keeps no other order. */
function inOrder<T>(named: Record<string, T> | undefined): [string, T][] {
  return Object.entries(named ?? {}).sort(([a], [b]) => (a < b ? -1 : 1));
}

/** The turn under way, for a page that comes in the middle of it. */
function turnOf({ turn }: Socket): Json {
  return turn ? { plannerTurnId: turn.id, plannerTurn: { turnId: turn.id, frames: turn.frames } } : {};
}

