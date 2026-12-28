import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { TaskLogEvent } from '../models/TaskLog';
import type { UsageRecord } from '../models/Usage';
import type { ExecutionActor } from '../models/Execution';
import type { AttemptEnding } from '../services/attemptEnd';
import type { AttemptKind } from '../services/attemptKind';
import { HeldSecrets } from '../services/HeldSecrets';
import { splitRunnerId } from '../services/runnerAccountIds';
import type { SessionMessage } from '../services/SessionMessage';
import type { RunOrigin } from '../services/TaskOrchestrator';
import { sessionDataDir } from '../utils/sessionStore';
import type { TaskLogLocation } from '../utils/taskLogStore';
import type { TelemetryContent, TelemetrySettings } from './contract';
import { readLinks, rememberLinks, type Wait } from './links';
import { now, point, ref, switchOf, type Fields, type Link, type Point, type Ref, type TextField } from './point';
import { Draft, hidePaths, type TextPool } from './text';

/**
 * What a session is observed by: every message it broadcasts, a task log's
 * entries as they happen, and the few facts no message carries.
 */
export type TelemetryEvent = SessionMessage
  | { type: 'session_closed' }
  /** Someone asked for work to start, a moment before it does: what a run it opens was caused by. */
  | { type: 'start_asked'; actor: ExecutionActor['kind'] }
  | { type: 'run_start'; origin?: RunOrigin }
  /** The run closed with no `execution_complete` to follow, or goes on only once a person acts. */
  | { type: 'run_ended' | 'run_waiting' }
  | ({ type: 'attempt' } & AttemptStep)
  /** The attempt that runs a delegated task opened its child plan. */
  | { type: 'child_opened'; taskId: string; session: string }
  /** A one-shot plan, which has no planner turn. */
  | { type: 'generation'; prompt: string }
  | { type: 'generation_end'; failed: boolean }
  /** One planner call's own record, before a ledger adds it up. */
  | { type: 'usage'; record: UsageRecord; turnId?: string }
  /** `waiting`: something of the turn, or what arrives meanwhile, goes again later; with no `resumeAt`, only once a person writes. */
  | { type: 'planner_limit'; waiting: boolean; resumeAt?: string }
  | { type: 'planner_wait_cancelled' }
  /** The task goes again by itself after a failure that passes: a provider's error, funds, a sign-in. */
  | { type: 'retry_wait'; taskId: string; kind: string; resumeAt: string }
  | { type: 'runner_limit'; taskId: string; runner: string; resumeAt?: string | null; cancelled?: boolean; retried?: boolean };

/**
 * What no log says of an attempt: that it was claimed, before anything of it
 * runs, that a turn a provider's passing error failed goes again in it, and how
 * it ended, once its result was checked.
 */
export type AttemptStep = { taskId: string; attempt: number } & (
  | { step: 'claimed'; kind: AttemptKind['kind'] }
  | { step: 'turn_retry'; delayMs: number }
  | { step: 'ended'; ending: AttemptEnding });

/** Read only while something is exported, so nothing here costs a session that is not. */
export interface TelemetryContext {
  provider?: string;
  model?: string;
  location?: TaskLogLocation;
  /** The credentials the host holds now, masked in every text. */
  held?: () => string[];
  task?: (id: string) => {
    runner?: string; model?: string;
    /** Its live attempt; absent while none is. */
    attempt?: number;
    after?: readonly string[];
    /** The round of the loop it checks or belongs to. */
    round?: number;
    /** Its usage is its child plan's, which that session's own chain tells. */
    delegated?: boolean;
  };
}

/** What every chain shares, replaced in place as the settings change. */
export interface Policy {
  content: TelemetrySettings['content'];
  /** The exporter's own credentials. */
  secrets: string[];
  pool: TextPool;
  /** The attempt each child plan's session runs under, told by the session above it. */
  parents: Map<string, { session: string; taskId: string; attempt?: Ref }>;
}

/** A call whose result never comes stays open until its turn ends; past this many, the oldest is ended. */
const MAX_OPEN = 512;
/** Entries that end or add to an attempt. One of an attempt never heard of opens nothing. */
const LATE: ReadonlySet<TaskLogEvent['type']> = new Set(['runner_ended', 'verdict', 'reported', 'handoff', 'usage']);
/** The points others hang from: saved while open, so that a killed process leaves no child without one. */
const PARENTS: ReadonlySet<string> = new Set(['planner_turn', 'generation', 'run', 'task', 'attempt', 'runner_turn', 'subagent', 'planner_compaction']);
/** Marks a tree is read for, which are spans too. */
const MARKS: ReadonlySet<string> = new Set(['usage_limit', 'waiting', 'resume', 'resend', 'wait_cancelled', 'turn_retry']);
const FAILED: ReadonlySet<AttemptEnding> = new Set<AttemptEnding>(['failed', 'unsettled', 'usage-limit', 'turn-failed', 'spawn-failed']);
/** What is kept of what ended, so that late usage finds its own: turns of a planner, tasks, attempts of each. */
const [KEPT_TURNS, KEPT_TASKS, KEPT_ATTEMPTS] = [8, 256, 4];
const MAX_LINKS = 32;
/** What of a name is read at all, far past any real one. */
const MAX_NAME = 8192;
const SEPARATOR = /[\\/]|%(?:2f|5c)/i;
/**
 * A name that holds a place on disk, whatever is put before it: a backslash or
 * an encoded separator; a slash that follows no name (`x//home`, `file:///`,
 * `C:/`); a dot folder; a home folder; or a file of weights. The slashes of
 * `openai/gpt-5` are none of these.
 */
const LOCAL_FILE = /\\|%(?:2f|5c)|^~|(?:^|[^\w.@+-])\/|(?:^|[^\w])\.|\/(?:home|users)\/|\.(?:gguf|ggml|safetensors|onnx|bin|pth?)$/i;
/** The name of the wait no task's id can be. */
const PLANNER = '';

/** A map that forgets its oldest past `limit`. */
function keep<K, V>(map: Map<K, V>, key: K, value: V, limit: number) {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value!);
}

/** Where a turn's events go: the planner's, or one attempt's. */
class Stream {
  turn?: Point;
  /** The last turn that ended, which usage that comes late is of. */
  last?: Point;
  /** The model a switch named, until a call reports its own. */
  switched?: string;
  /** Usage is told by another chain. */
  uncounted?: boolean;
  readonly agents = new Map<string, Point>();
  readonly tools = new Map<string, Point>();
  /** Calls whose result came, so that a repeat of either adds nothing. */
  readonly settled = new Set<string>();
  constructor(readonly root: Point, public model: Fields, readonly number = 0, readonly turnId?: string) {}

  endTurn() {
    this.last = this.turn ?? this.last;
    this.turn = undefined;
    this.agents.clear();
    this.tools.clear();
    this.settled.clear();
  }
}

/**
 * One session's events as traces: one for each planner turn and one for each
 * run, each linked to the one before it, and to what caused it where that is
 * known. A point is sent when it ends, to whichever signals are on, so logs
 * alone hold the same tree by its ids.
 *
 * Nothing stays open across a wait: a run with nothing at work ends its span,
 * and goes on under the same `ordewell.run.id` in a trace that links back.
 *
 * It knows events, never a provider: an id it has not heard of is a value.
 */
export class Chain {
  private planner?: Stream;
  private readonly turns = new Map<string, Stream>();
  private lastTurn?: Ref;
  private run?: Point;
  /** Outlives the run's span: see the class. */
  private runId?: string;
  private lastRun?: Ref;
  private asked?: { actor: string; cause?: Ref };
  /** The open span of each task under the open run. */
  private readonly tasks = new Map<string, Point>();
  /** Each task's latest attempts, the last one live while its root is open. */
  private readonly attempts = new Map<string, Stream[]>();
  private waits = new Map<string, Wait>();
  private readonly compactions = new Map<string, Point>();
  private readonly active = new Set<Point>();
  private file?: string;
  /** The session's folder was there once: gone since, it was deleted, and is not made again. */
  private stored = false;
  /** What a process that was killed had open, until this one opens a root of its own. */
  private orphans: Point[] = [];
  private previous?: Ref;
  private readonly secrets = new HeldSecrets();
  private held?: () => string[];

  constructor(private readonly session: string, private readonly policy: Policy, private readonly send: (p: Point) => void) {}

  private open(name: string, attrs: Fields, { parent, cause, links = [] }: { parent?: Ref; cause?: Ref; links?: Link[] } = {}) {
    if (!parent) this.recover();
    const previous = parent ? undefined : this.previous;
    const above = parent ? undefined : this.policy.parents.get(this.session);
    const why: Link[] = [
      ...(cause ? [{ ...ref(cause), rel: 'cause' as const }] : []),
      ...(above?.attempt ? [{ ...above.attempt, rel: 'parent_plan' as const }] : []),
      ...links,
    ];
    // One link to a span, which says the most of it: that it came before is the least.
    const all = [
      ...(previous && !why.some(l => l.spanId === previous.spanId) ? [{ ...ref(previous), rel: 'previous' as const }] : []),
      ...why.filter((link, i) => why.findIndex(l => l.spanId === link.spanId) === i),
    ];
    const p = point(name, {
      'session.id': this.session, 'gen_ai.conversation.id': this.session, ...attrs,
      ...(previous && { 'ordewell.previous_trace_id': previous.traceId, 'ordewell.previous_span_id': previous.spanId }),
      ...(cause && { 'ordewell.cause_trace_id': cause.traceId, 'ordewell.cause_span_id': cause.spanId }),
      ...(above && { 'ordewell.parent_session.id': above.session, 'ordewell.parent_task.id': this.name(above.taskId) }),
      ...(above?.attempt && { 'ordewell.parent_trace_id': above.attempt.traceId, 'ordewell.parent_attempt_span_id': above.attempt.spanId }),
    }, parent && ref(parent), all.slice(0, MAX_LINKS));
    if (!parent) this.previous = ref(p);
    if (this.active.size >= MAX_OPEN) this.evict();
    this.active.add(p);
    if (PARENTS.has(name)) this.remember();
    return p;
  }

  /** Writes down what a later process, or this one after a restart of the export, goes on from. */
  private remember() {
    if (!this.file || !this.previous) return;
    const open = [...this.orphans, ...this.active].filter(p => PARENTS.has(p.name));
    rememberLinks(this.file, { ...this.previous, waits: this.waits, open }, !this.stored);
    this.stored = true;
  }

  /**
   * Ends what a killed process left open, at the last moment it was known to
   * run. Only as this one opens a root: until then the process that has the
   * session may well be alive, and this one only reading.
   */
  private recover() {
    for (const p of this.orphans.splice(0)) this.send({ ...p, attributes: { ...p.attributes, 'ordewell.outcome': 'interrupted' } });
  }

  private evict() {
    let oldest: Point | undefined;
    for (const p of this.active) {
      if (p.name === 'execute_tool' || p.name === 'subagent') return this.finish(p);
      if (p.parent) oldest ??= p;
    }
    this.finish(oldest);
  }

  private finish(p?: Point, failed = false) {
    if (!p || !this.active.delete(p)) return;
    for (const child of this.active) if (child.parent?.spanId === p.spanId) this.finish(child);
    p.failed ||= failed;
    p.end = now();
    this.seal(p);
    // A copy: a stream may keep the ended point to parent a late event by, and need not keep its text.
    this.send({ ...p });
    delete p.content;
    if (PARENTS.has(p.name)) this.remember();
  }

  /** Text is gathered raw and masked here, once whole: see {@link Draft}. */
  private seal(p: Point) {
    const drafts = Object.entries(p.drafts ?? {}) as [TextField, Draft][];
    delete p.drafts;
    if (!drafts.length) return;
    const mask = (text: string) => {
      const masked = this.mask(text);
      return this.policy.content.filePaths ? masked : hidePaths(masked);
    };
    p.content = {};
    for (const [field, draft] of drafts) {
      const { text, cut } = draft.seal(mask);
      if (text) p.content[field] = text;
      if (cut) p.attributes['ordewell.truncated'] = true;
    }
  }

  /** `text` without a credential of the export's own or of the host's. */
  private mask(text: string) {
    this.secrets.hold(...this.policy.secrets, ...this.held?.() ?? []);
    return this.secrets.redact(text);
  }

  private draft(p: Point, field: TextField): Draft | undefined {
    if (!this.policy.content[switchOf(field)] || !this.active.has(p)) return undefined;
    return (p.drafts ??= {})[field] ??= new Draft(this.policy.pool);
  }

  private note(p: Point, field: TextField, text: string | undefined) {
    if (text) this.draft(p, field)?.settle(text);
  }

  /** An event at one moment. The ones a tree is read for are spans too; the rest only log records. */
  private mark(name: string, parent: Ref, attrs: Fields = {}, cause?: Ref, failed = false) {
    const p = this.open(name, attrs, { parent, cause });
    p.logOnly = !MARKS.has(name);
    this.finish(p, failed);
    return ref(p);
  }

  /** An id or a model's name, which a user can have typed: masked, short, and without the folder of a local model's file. */
  private name(value: string) {
    // Masked whole: a cut, or a folder taken off, can leave a part of a secret no rule knows.
    const masked = this.mask(value.slice(0, MAX_NAME));
    return (LOCAL_FILE.test(masked) ? masked.split(SEPARATOR).pop()! : masked).slice(0, 128);
  }

  private model(provider?: string, model?: string): Fields {
    const { runner, account } = splitRunnerId(provider ?? '');
    return {
      ...(runner && { 'gen_ai.provider.name': this.name(runner) }),
      ...(account && { 'ordewell.account': account }),
      ...(model && { 'gen_ai.request.model': this.name(model) }),
    };
  }

  private openRun(attrs: Fields = {}, cause?: Ref) {
    if (this.run) return this.run;
    this.runId ??= randomUUID();
    this.run = this.open('run', { 'ordewell.run.id': this.runId, ...attrs }, { cause });
    this.lastRun = ref(this.run);
    return this.run;
  }

  private endRun(outcome: string, failed = false) {
    if (this.run) this.run.attributes['ordewell.outcome'] = outcome;
    this.finish(this.run, failed);
    this.run = undefined;
    this.tasks.clear();
  }

  private live(id: string) {
    const last = this.attempts.get(id)?.at(-1);
    return last && this.active.has(last.root) ? last : undefined;
  }

  /** A limit holds the run, or a person does: with nothing at work its span ends here, however long that lasts. */
  private rest() {
    if ([...this.attempts.keys()].some(id => this.live(id))) return;
    this.endRun('waiting');
  }

  private claim(id: string, n: number, ctx: TelemetryContext, kind?: string) {
    const info = ctx.task?.(id);
    const wait = this.waits.get(id);
    const before = this.attempts.get(id) ?? [];
    const cause = wait ?? before.at(-1)?.root;
    this.finish(this.live(id)?.root);
    const run = this.openRun(wait && { 'ordewell.run.trigger': 'resume' }, wait);
    const after = (info?.after ?? []).slice(0, MAX_LINKS);
    const shared: Fields = {
      'ordewell.run.id': this.runId!, 'ordewell.task.id': this.name(id),
      ...(info?.round && { 'ordewell.loop.round': info.round }),
      ...(after.length && { 'ordewell.task.dependencies': after.map(dep => this.name(dep)).join(',') }),
    };
    let task = this.tasks.get(id);
    if (!task || !this.active.has(task)) {
      const links = after.flatMap((dep): Link[] => {
        const last = this.attempts.get(dep)?.at(-1);
        return last ? [{ ...ref(last.root), rel: 'dependency' }] : [];
      });
      this.tasks.set(id, task = this.open('task', shared, { parent: run, links }));
    }
    const model = this.model(info?.runner, info?.model);
    const root = this.open('attempt', { ...shared, ...model, 'ordewell.attempt': n, ...(kind && { 'ordewell.attempt.kind': kind }) }, { parent: task, cause });
    if (wait) {
      this.waits.delete(id);
      this.mark('resume', root, model, wait);
    }
    const stream = new Stream(root, model, n);
    stream.uncounted = info?.delegated;
    keep(this.attempts, id, [...before, stream].slice(-KEPT_ATTEMPTS), KEPT_TASKS);
    return stream;
  }

  /**
   * The attempt an entry is of: a live one, or one that ended, which only its
   * usage still concerns. One whose claim was not heard, because the export was
   * turned on since, begins at its first entry.
   */
  private attemptOf(id: string, n: number, events: readonly TaskLogEvent[], ctx: TelemetryContext) {
    const known = this.attempts.get(id)?.find(a => a.number === n);
    if (known || !events.length || events.every(e => LATE.has(e.type))) return known;
    if (n <= (this.attempts.get(id)?.at(-1)?.number ?? 0)) return undefined;
    return ctx.task && ctx.task(id).attempt !== n ? undefined : this.claim(id, n, ctx);
  }

  /**
   * Something waits: a moment of its own, never a span held open, which what
   * goes on later links to. `until` is when that is by itself, where it is known.
   */
  private wait(key: string, reason: string, parent: Ref, cause: Ref, until?: string | null) {
    const at = this.mark('waiting', parent, {
      'ordewell.wait.reason': reason, 'ordewell.wait.reset': until ? 'known' : 'unknown', ...(until && { 'ordewell.resume_at': until }),
    }, cause);
    keep(this.waits, key, { ...at, ...(until && { until }) }, KEPT_TASKS);
    this.remember();
  }

  private cancelWait(key: string) {
    const wait = this.waits.get(key);
    if (!wait?.until) return;
    this.mark('wait_cancelled', wait, {}, wait);
    this.waits.set(key, ref(wait));
    this.remember();
  }

  /**
   * Every record is counted once, an aggregate too: it holds only what no call
   * reported (see `UsageRecordBuilder.turnTotal`). It goes on the span it is of
   * while that is open and of the same model; what comes later, and another
   * model's, is a span of its own, so no token is on two spans or under the
   * wrong model. An estimate, a context reading and a billing notice measured
   * nothing, and a measure nobody reported stays absent.
   */
  private usage(r: UsageRecord, of: Ref, owner?: Point) {
    if (r.estimate || r.compacted) return;
    const tokens: Fields = {
      ...(r.inputTokens !== undefined && { 'gen_ai.usage.input_tokens': r.inputTokens }),
      ...(r.outputTokens !== undefined && { 'gen_ai.usage.output_tokens': r.outputTokens }),
      ...(r.cachedInputTokens !== undefined && { 'gen_ai.usage.cache_read.input_tokens': r.cachedInputTokens }),
    };
    if (!Object.keys(tokens).length && !r.reportedCost) return;
    const actual = this.model(r.source, r.model);
    const model = actual['gen_ai.request.model'];
    delete actual['gen_ai.request.model'];
    const into = owner && this.active.has(owner) ? owner.attributes : undefined;
    const own = into && (!model || model === into['gen_ai.response.model'] || (!into['gen_ai.response.model'] && !r.aggregate));
    if (own) {
      for (const [key, count] of Object.entries(tokens)) into[key] = Number(into[key] ?? 0) + Number(count);
      if (model) into['gen_ai.response.model'] = model;
      const [asked, provider] = [into['gen_ai.provider.name'], actual['gen_ai.provider.name']];
      if (!r.aggregate && provider && provider !== asked) {
        if (asked) into['ordewell.requested.provider'] ??= asked;
        into['gen_ai.provider.name'] = provider;
      }
    }
    const p = this.open('usage', {
      ...actual, ...(own && into['gen_ai.request.model'] && { 'gen_ai.request.model': into['gen_ai.request.model'] }), ...(model && { 'gen_ai.response.model': model }), ...tokens,
      'gen_ai.operation.name': 'chat', 'ordewell.aggregate': !!r.aggregate,
      ...(r.purpose && { 'ordewell.usage.purpose': this.name(r.purpose) }),
      ...(r.reportedCost && { 'ordewell.cost.amount': r.reportedCost.amount, 'ordewell.cost.currency': this.name(r.reportedCost.currency) }),
    }, { parent: of });
    p.logOnly = own;
    this.finish(p);
  }

  private endTurn(s: Stream, failed = false) {
    if (s.turn && s.switched) s.turn.attributes['gen_ai.response.model'] ??= s.switched;
    this.finish(s.turn, failed);
    s.endTurn();
  }

  private child(s: Stream, e: SessionMessage | TaskLogEvent | Extract<TelemetryEvent, { type: 'usage' }>) {
    const agent = e.type === 'usage' ? e.record.subagentId : 'subagentId' in e ? e.subagentId : undefined;
    const doer = agent ? s.agents.get(agent) : undefined;
    if (e.type === 'usage') {
      const of = doer ?? s.turn ?? s.last ?? s.root;
      if (!s.uncounted) this.usage(e.record, of, of);
      return;
    }
    if (!this.active.has(s.root)) return;
    const parent = (doer && this.active.has(doer) && doer) || s.turn || s.root;
    switch (e.type) {
      case 'turn_start': case 'command':
        this.endTurn(s);
        s.turn = this.open('runner_turn', { ...s.model, 'gen_ai.operation.name': 'chat' }, { parent: s.root });
        this.note(s.turn, 'prompts', e.type === 'turn_start' ? e.message : [e.name, e.args].filter(Boolean).join(' '));
        break;
      case 'message_delivered':
        this.note(parent, 'prompts', e.text);
        break;
      case 'turn_end': case 'runner_ended':
        if (e.type === 'turn_end') {
          if (!s.turn) break;
          s.turn.attributes['ordewell.outcome'] = e.reason;
        }
        this.mark(e.type, parent);
        this.endTurn(s, e.type === 'turn_end' && e.reason === 'failed');
        break;
      case 'planner_text_delta': case 'text_delta':
        this.draft(parent, 'replies')?.stream(e.text);
        break;
      case 'planner_text_retracted':
        this.draft(parent, 'replies')?.retract();
        break;
      case 'text':
        this.note(parent, 'replies', e.text);
        break;
      case 'planner_message':
        // The whole reply, in place of everything streamed.
        this.draft(parent, 'replies')?.replace(e.content);
        break;
      case 'planner_thinking_delta': case 'thinking_delta':
        this.draft(parent, 'thinking')?.stream(e.text);
        break;
      case 'thinking':
        this.note(parent, 'thinking', e.text);
        break;
      case 'subagent_started': {
        if (doer) break;
        const started = this.open('subagent', { 'gen_ai.operation.name': 'invoke_agent', ...this.model(undefined, e.model) }, { parent });
        this.note(started, 'prompts', e.brief);
        s.agents.set(e.subagentId, started);
        break;
      }
      case 'subagent_finished':
        // Kept, ended: its usage can still come.
        if (doer && !this.active.has(doer)) break;
        if (doer) {
          doer.attributes['ordewell.outcome'] = e.outcome;
          if (e.digest) this.draft(doer, 'replies')?.replace(e.digest);
        }
        this.mark(e.type, parent, { 'ordewell.outcome': e.outcome });
        this.finish(doer, e.outcome === 'failed');
        break;
      case 'research_step': case 'tool_call': {
        const id = e.type === 'tool_call' ? e.id : e.toolCallId;
        const key = id ?? (e.type === 'tool_call' ? e.name : e.tool);
        if (id && (s.tools.has(id) || s.settled.has(id))) break;
        const tool = this.open('execute_tool', { 'gen_ai.operation.name': 'execute_tool' }, { parent });
        this.note(tool, 'toolName', e.type === 'tool_call' ? e.name : e.toolLabel ?? e.tool);
        this.note(tool, 'toolArguments', e.args);
        s.tools.set(key, tool);
        break;
      }
      case 'research_step_done': case 'tool_result': {
        const [id, success, output] = e.type === 'tool_result' ? [e.id, e.success, e.output] : [e.step.toolCallId, e.step.success, e.step.result];
        const key = id ?? (e.type === 'tool_result' ? '' : e.step.tool);
        if (id && s.settled.has(id)) break;
        if (id) s.settled.add(id);
        const tool = s.tools.get(key);
        if (tool) {
          tool.attributes['ordewell.success'] = success;
          this.note(tool, 'toolOutput', output);
        }
        this.mark('tool_result', tool ?? parent, { 'ordewell.success': success });
        this.finish(tool, !success);
        s.tools.delete(key);
        break;
      }
      case 'verdict':
        this.mark(e.type, parent, { 'ordewell.outcome': e.verdict.outcome });
        break;
      case 'model_switched': {
        const to = this.model(undefined, e.to.model);
        this.mark(e.type, parent, to);
        s.switched = to['gen_ai.request.model'] as string | undefined;
        // What is asked for changes only where the plan took the switch over.
        if (e.plan?.model) s.model = { ...s.model, ...this.model(undefined, e.plan.model.model) };
        break;
      }
      case 'error':
        this.mark(e.type, parent, {}, undefined, true);
        break;
      case 'approval_settled': case 'approval_decided': case 'approval_request': case 'approval_requested':
      case 'approval_withdrawn': case 'script_run': case 'script_exit': case 'reported':
      case 'compaction':
        this.mark(e.type, parent);
        break;
    }
  }

  /** A phase of a planner's compaction, in a turn or, for a `/compact`, in none. A repeat of either phase adds nothing. */
  private compaction({ compaction: c, turnId }: Extract<SessionMessage, { type: 'planner_compaction' }>) {
    const parent = this.streamOf(turnId)?.root ?? this.previous;
    let span = this.compactions.get(c.id);
    if (!parent || (span && (c.phase === 'started' || !this.active.has(span)))) return;
    span ??= this.open('planner_compaction', { 'ordewell.compaction.trigger': c.trigger }, { parent });
    keep(this.compactions, c.id, span, KEPT_TURNS);
    if (c.phase !== 'ended') return;
    span.attributes['ordewell.outcome'] = c.outcome;
    this.finish(span, c.outcome === 'failed');
  }

  /** The planner turn something is of: the one it names, open or not, and else the open one. */
  private streamOf(turnId?: string) {
    return turnId === undefined || turnId === this.planner?.turnId ? this.planner : this.turns.get(turnId);
  }

  private startTurn(event: Extract<TelemetryEvent, { type: 'generation' | 'planner_turn_started' }>, ctx: TelemetryContext) {
    const asked = event.type === 'planner_turn_started' ? event : undefined;
    if (asked && (this.planner?.turnId === asked.turnId || this.turns.has(asked.turnId))) return;
    this.finish(this.planner?.root);
    // An ask nothing came of explains no later run.
    this.asked = undefined;
    const model = this.model(ctx.provider, ctx.model);
    const wait = this.waits.get(PLANNER);
    const run = asked?.supervisor ? this.run ?? this.lastRun : undefined;
    const root = this.open(asked ? 'planner_turn' : 'generation', {
      'gen_ai.operation.name': 'chat', ...model, 'ordewell.turn.trigger': run ? 'supervisor' : 'user',
      ...(asked?.wakeUps?.length && { 'ordewell.turn.wake_ups': asked.wakeUps.length }),
      ...(run && this.runId && { 'ordewell.run.id': this.runId }),
    }, { cause: wait ?? run, links: run && [{ ...ref(run), rel: 'run' }] });
    this.lastTurn = ref(root);
    this.note(root, 'prompts', event.prompt);
    if (wait) {
      this.waits.delete(PLANNER);
      this.mark('resend', root, model, wait);
    }
    this.planner = new Stream(root, model, 0, asked?.turnId);
    if (asked) keep(this.turns, asked.turnId, this.planner, KEPT_TURNS);
  }

  private startRun(origin?: RunOrigin) {
    this.endRun('superseded');
    this.runId = undefined;
    const itself = origin === 'limit-reset' || origin === 'loop';
    const asked = itself ? undefined : this.asked;
    const trigger = asked?.actor ?? origin;
    const cause = asked ? asked.cause
      : origin === 'limit-reset' ? [...this.waits].filter(([key]) => key !== PLANNER).at(-1)?.[1]
        : origin === 'loop' ? this.lastRun : undefined;
    this.asked = undefined;
    this.openRun(trigger ? { 'ordewell.run.trigger': trigger } : {}, cause);
  }

  private attemptStep(e: AttemptStep, ctx: TelemetryContext) {
    const known = this.attempts.get(e.taskId)?.find(a => a.number === e.attempt);
    if (e.step === 'claimed') {
      if (!known) this.claim(e.taskId, e.attempt, ctx, e.kind);
      return;
    }
    if (!known || !this.active.has(known.root)) return;
    if (e.step === 'turn_retry') {
      this.mark('turn_retry', known.root, { 'ordewell.wait.reason': 'transient', 'ordewell.wait.delay_ms': e.delayMs }, known.turn ?? known.last);
      return;
    }
    known.root.attributes['ordewell.outcome'] = e.ending;
    this.endTurn(known);
    this.finish(known.root, FAILED.has(e.ending));
    if ([...this.waits].some(([key, { until }]) => key !== PLANNER && until)) this.rest();
  }

  /** A task's attempt ended on what a wait fixes. Its span ends with it: the next attempt can be hours away. */
  private taskWaits(id: string, reason: string, until: string | null | undefined, limitOf?: string) {
    if (this.waits.has(id)) return;
    const last = this.attempts.get(id)?.at(-1);
    if (!last) return;
    if (this.active.has(last.root)) {
      this.endTurn(last);
      this.finish(last.root, true);
    }
    const task = this.tasks.get(id);
    const cause = limitOf === undefined ? ref(last.root) : this.mark('usage_limit', last.root, this.model(limitOf));
    this.wait(id, reason, task ?? last.root, cause, until);
    if (task) task.attributes['ordewell.outcome'] = 'waiting';
    this.finish(task);
    this.tasks.delete(id);
    // With no reset known the run goes on with other work, and says itself when it has none.
    if (until) this.rest();
  }

  observe(event: TelemetryEvent, ctx: TelemetryContext) {
    this.held = ctx.held ?? this.held;
    if (!this.file && ctx.location && event.type !== 'session_closed') {
      const { baseDir, rootSessionId } = ctx.location;
      this.file = join(sessionDataDir(this.session, baseDir, rootSessionId), 'otel-link.json');
      const saved = readLinks(this.file);
      if (saved && !this.previous) {
        this.previous = ref(saved);
        this.orphans = saved.open;
        this.waits = saved.waits;
      }
    }
    switch (event.type) {
      case 'session_closed': this.close(); break;
      case 'generation': case 'planner_turn_started': this.startTurn(event, ctx); break;
      case 'generation_end': case 'planner_turn_ended': {
        if (!this.planner || (event.type === 'planner_turn_ended' && event.turnId !== this.planner.turnId)) break;
        const { root } = this.planner;
        if (event.type === 'planner_turn_ended') {
          root.attributes['ordewell.outcome'] = event.outcome;
          this.mark(event.type, root, { 'ordewell.outcome': event.outcome });
        }
        this.finish(root, event.type === 'planner_turn_ended' ? event.outcome === 'error' : event.failed);
        this.planner = undefined;
        break;
      }
      case 'planner_limit': {
        // One turn has one limit; its wait goes with the turn after it.
        if (!this.planner || this.waits.has(PLANNER)) break;
        const { root } = this.planner;
        const limit = this.mark('usage_limit', root);
        if (event.waiting) this.wait(PLANNER, 'usage-limit', root, limit, event.resumeAt);
        break;
      }
      case 'planner_wait_cancelled': this.cancelWait(PLANNER); break;
      case 'runner_limit':
        if (event.cancelled) this.cancelWait(event.taskId);
        else this.taskWaits(event.taskId, 'usage-limit', event.resumeAt, event.runner);
        break;
      case 'retry_wait': this.taskWaits(event.taskId, event.kind, event.resumeAt); break;
      case 'start_asked': {
        const { actor } = event;
        // Autorun follows the turn that wrote the plan, which can be over by now. A person's own start has no turn behind it.
        const turn = this.planner && this.active.has(this.planner.root) ? this.planner.root : undefined;
        const cause = actor === 'user' ? undefined : actor === 'autorun' ? turn ?? this.lastTurn : turn;
        this.asked = { actor, cause: cause && ref(cause) };
        break;
      }
      case 'run_start': this.startRun(event.origin); break;
      case 'run_waiting': if (this.run) this.rest(); break;
      case 'run_ended': this.endRun('closed'); break;
      case 'attempt': this.attemptStep(event, ctx); break;
      case 'child_opened': {
        const attempt = this.live(event.taskId)?.root;
        if (attempt) attempt.attributes['ordewell.child_session.id'] = event.session;
        keep(this.policy.parents, event.session, { session: this.session, taskId: event.taskId, attempt: attempt && ref(attempt) }, KEPT_TASKS);
        break;
      }
      case 'status_update':
        for (const { id, status } of event.tasks) {
          if (status === 'completed' || status === 'skipped') this.waits.delete(id);
          const task = this.tasks.get(id);
          // A batch can be older than the attempt a retry began since.
          if (!task || this.live(id) || !['completed', 'failed', 'skipped'].includes(status)) continue;
          task.attributes['ordewell.outcome'] = status;
          this.finish(task, status === 'failed');
          this.tasks.delete(id);
        }
        break;
      case 'task_log': {
        const { taskId, events } = event;
        const attempt = this.attemptOf(taskId, event.attempt, events, ctx);
        for (const entry of events) {
          if (attempt) this.child(attempt, entry);
          else if (entry.type === 'usage' && this.previous && !ctx.task?.(taskId).delegated) this.usage(entry.record, this.previous);
        }
        break;
      }
      case 'execution_stopped': case 'execution_complete':
        if (!this.run) break;
        this.mark(event.type, this.run);
        this.endRun(event.type === 'execution_stopped' ? 'stopped' : 'completed', 'summary' in event && event.summary.failed > 0);
        break;
      case 'planner_compaction': this.compaction(event); break;
      default: {
        const turnId = 'turnId' in event ? event.turnId : undefined;
        const stream = this.streamOf(turnId);
        if (stream) this.child(stream, event);
        else if (event.type === 'usage') {
          // A `/compact` spends tokens in no turn: they are its own, and else of the trace before it.
          const compacting = [...this.compactions.values()].find(p => this.active.has(p));
          const of = compacting ?? this.previous;
          if (of) this.usage(event.record, of, compacting);
        }
      }
    }
  }

  /** Drops what the switches just turned off let in. A path is not cut from a draft: it is masked by the switch as it stands when its point ends. */
  revoke(off: ReadonlySet<TelemetryContent>) {
    for (const { drafts } of this.active) {
      for (const field of Object.keys(drafts ?? {}) as TextField[]) {
        if (!off.has(switchOf(field))) continue;
        drafts![field]!.clear();
        delete drafts![field];
      }
    }
  }

  /**
   * Ends everything open, as cut short. What ended stays known, for usage that
   * is still on its way; the rest is read afresh if the session opens again,
   * since another process can have had it meanwhile.
   */
  close() {
    for (const p of this.active) p.attributes['ordewell.outcome'] ??= 'interrupted';
    for (const p of this.active) if (!p.parent) this.finish(p);
    for (const p of this.active) this.finish(p);
    this.planner = this.run = this.runId = this.asked = this.lastRun = this.lastTurn = undefined;
    this.tasks.clear();
    this.file = undefined;
    this.previous = undefined;
    this.orphans = [];
    this.waits = new Map();
  }
}
