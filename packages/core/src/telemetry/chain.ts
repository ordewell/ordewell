import { join } from 'node:path';
import type { TaskLogEvent } from '../models/TaskLog';
import type { UsageRecord } from '../models/Usage';
import { HeldSecrets } from '../services/HeldSecrets';
import { splitRunnerId } from '../services/runnerAccountIds';
import type { SessionMessage } from '../services/SessionMessage';
import { sessionDataDir } from '../utils/sessionStore';
import type { TaskLogLocation } from '../utils/taskLogStore';
import type { TelemetryContent, TelemetrySettings } from './contract';
import { previousRoot, rememberRoot } from './links';
import { now, point, ref, switchOf, type Fields, type Point, type Ref, type TextField } from './point';
import { Draft, hidePaths, type TextPool } from './text';

/**
 * What a session is observed by: every message it broadcasts, a task log's
 * entries as they happen, and the few facts no message carries.
 */
export type TelemetryEvent = SessionMessage
  | { type: 'run_start' | 'session_closed' }
  /** A one-shot plan, which has no planner turn. */
  | { type: 'generation'; prompt: string }
  | { type: 'generation_end'; failed: boolean }
  /** One planner call's own record, before a ledger adds it up. */
  | { type: 'usage'; record: UsageRecord }
  | { type: 'planner_limit'; waiting: boolean; resumeAt?: string }
  | { type: 'runner_limit'; taskId: string; runner: string; resumeAt?: string | null; cancelled?: boolean; retried?: boolean };

/** Read only while something is exported, so nothing here costs a session that is not. */
export interface TelemetryContext {
  provider?: string;
  model?: string;
  location?: TaskLogLocation;
  /** The credentials the host holds now, masked in every text. */
  held?: () => string[];
  task?: (id: string) => { runner?: string; model?: string; attempt?: number };
}

/** What every chain shares, replaced in place as the settings change. */
export interface Policy {
  content: TelemetrySettings['content'];
  /** The exporter's own credentials. */
  secrets: string[];
  pool: TextPool;
}

/** A call whose result never comes stays open until its turn ends; past this many, the oldest is ended. */
const MAX_OPEN = 512;
/** Entries that end or add to an attempt. One that comes after its run is over opens nothing. */
const LATE: ReadonlySet<TaskLogEvent['type']> = new Set(['runner_ended', 'verdict', 'reported', 'handoff', 'usage']);

/** Where a turn's events go: the planner's, or one attempt's. */
class Stream {
  turn?: Point;
  readonly agents = new Map<string, Point>();
  readonly tools = new Map<string, Point>();
  constructor(readonly root: Point, readonly model: Fields) {}

  endTurn() {
    this.turn = undefined;
    this.agents.clear();
    this.tools.clear();
  }
}
interface Task {
  root: Point;
  attempt?: Stream;
  wait?: Point;
}

/**
 * One session's events as traces: one for each planner turn and one for each
 * run, each linked to the one before it. A point is sent when it ends, to
 * whichever signals are on, so logs alone hold the same tree by its ids.
 *
 * It knows events, never a provider: an id it has not heard of is a value.
 */
export class Chain {
  private planner?: Stream;
  private resend?: Point;
  private run?: Point;
  private readonly tasks = new Map<string, Task>();
  private readonly active = new Set<Point>();
  private file?: string;
  private previous?: Ref;
  private readonly secrets = new HeldSecrets();
  private held?: () => string[];

  constructor(private readonly session: string, private readonly policy: Policy, private readonly send: (p: Point) => void) {}

  private open(name: string, attrs: Fields, parent?: Ref, cause?: Ref) {
    const previous = parent ? undefined : this.previous;
    cause ??= previous;
    const links = previous ? [previous] : [];
    if (cause && cause.spanId !== previous?.spanId) links.push(ref(cause));
    const p = point(name, {
      'session.id': this.session, 'gen_ai.conversation.id': this.session, ...attrs,
      ...(previous && { 'ordewell.previous_trace_id': previous.traceId, 'ordewell.previous_span_id': previous.spanId }),
      ...(cause && { 'ordewell.cause_trace_id': cause.traceId, 'ordewell.cause_span_id': cause.spanId }),
    }, parent && ref(parent), links);
    if (!parent) {
      this.previous = ref(p);
      if (this.file) rememberRoot(this.file, this.previous);
    }
    if (this.active.size >= MAX_OPEN) this.evict();
    this.active.add(p);
    return p;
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
  }

  /** Text is gathered raw and masked here, once whole: see {@link Draft}. */
  private seal(p: Point) {
    const drafts = Object.entries(p.drafts ?? {}) as [TextField, Draft][];
    delete p.drafts;
    if (!drafts.length) return;
    this.secrets.hold(...this.policy.secrets, ...this.held?.() ?? []);
    const mask = (text: string) => {
      const masked = this.secrets.redact(text);
      return this.policy.content.filePaths ? masked : hidePaths(masked);
    };
    p.content = {};
    for (const [field, draft] of drafts) {
      const { text, cut } = draft.seal(mask);
      if (text) p.content[field] = text;
      if (cut) p.attributes['ordewell.truncated'] = true;
    }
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
    const p = this.open(name, attrs, parent, cause);
    p.logOnly = !['usage_limit', 'resume', 'resend', 'wait_cancelled'].includes(name);
    this.finish(p, failed);
    return ref(p);
  }

  /** An id or a model's name, which a user can have typed: masked, short, and without the folder of a local model's file. */
  private name(value: string) {
    this.secrets.hold(...this.policy.secrets);
    const short = /^(?:[\\/~.]|[A-Za-z]:[\\/])/.test(value) ? value.split(/[\\/]/).pop()! : value;
    return this.secrets.redact(short.slice(0, 128));
  }

  private model(provider?: string, model?: string): Fields {
    const { runner, account } = splitRunnerId(provider ?? '');
    return {
      ...(runner && { 'gen_ai.provider.name': this.name(runner) }),
      ...(account && { 'ordewell.account': account }),
      ...(model && { 'gen_ai.request.model': this.name(model) }),
    };
  }

  private attempt(id: string, ctx: TelemetryContext, number?: number) {
    const info = ctx.task?.(id);
    const n = number || info?.attempt;
    let task = this.tasks.get(id);
    if (!task) {
      this.run ??= this.open('run', {});
      task = { root: this.open('task', { 'ordewell.task.id': this.name(id) }, this.run) };
      this.tasks.set(id, task);
    }
    if (task.attempt && (!n || task.attempt.root.attributes['ordewell.attempt'] === n)) return task.attempt;
    this.finish(task.attempt?.root);
    const model = this.model(info?.runner, info?.model);
    if (!n) return new Stream(task.root, model);
    this.finish(task.wait);
    const root = this.open('attempt', { ...model, 'ordewell.attempt': n }, task.root, task.wait);
    if (task.wait) this.mark('resume', root, model, task.wait);
    task.wait = undefined;
    return task.attempt = new Stream(root, model);
  }

  /**
   * Every record adds to a total, an aggregate too: it holds only what no call
   * reported (see `UsageRecordBuilder.turnTotal`). An estimate, a context
   * reading and a billing notice measured nothing.
   */
  private usage(r: UsageRecord, parent: Ref, owner?: Point) {
    if (r.estimate || r.compacted || (r.inputTokens === undefined && r.outputTokens === undefined && !r.reportedCost)) return;
    const tokens: Fields = {
      ...(r.inputTokens !== undefined && { 'gen_ai.usage.input_tokens': r.inputTokens }),
      ...(r.outputTokens !== undefined && { 'gen_ai.usage.output_tokens': r.outputTokens }),
      ...(r.cachedInputTokens !== undefined && { 'gen_ai.usage.cache_read.input_tokens': r.cachedInputTokens }),
    };
    const model = r.model && this.name(r.model);
    if (owner && this.active.has(owner)) {
      for (const [key, count] of Object.entries(tokens)) owner.attributes[key] = Number(owner.attributes[key] ?? 0) + Number(count);
      if (model && !r.aggregate) owner.attributes['gen_ai.response.model'] = model;
    }
    this.mark('usage', parent, {
      ...this.model(r.source, r.model), ...(model && { 'gen_ai.response.model': model }), ...tokens,
      'gen_ai.operation.name': 'chat', 'ordewell.aggregate': !!r.aggregate,
      ...(r.purpose && { 'ordewell.usage.purpose': this.name(r.purpose) }),
      ...(r.reportedCost && { 'ordewell.cost.amount': r.reportedCost.amount, 'ordewell.cost.currency': this.name(r.reportedCost.currency) }),
    });
  }

  private child(s: Stream, e: SessionMessage | TaskLogEvent | Extract<TelemetryEvent, { type: 'usage' }>) {
    const agent = e.type === 'usage' ? e.record.subagentId : 'subagentId' in e ? e.subagentId : undefined;
    const parent = (agent && s.agents.get(agent)) || s.turn || s.root;
    switch (e.type) {
      case 'turn_start': case 'command':
        this.finish(s.turn);
        s.endTurn();
        s.turn = this.open('runner_turn', { ...s.model, 'gen_ai.operation.name': 'chat' }, s.root);
        this.note(s.turn, 'prompts', e.type === 'turn_start' ? e.message : [e.name, e.args].filter(Boolean).join(' '));
        break;
      case 'message_delivered':
        this.note(parent, 'prompts', e.text);
        break;
      case 'turn_end': case 'runner_ended':
        if (e.type === 'turn_end' && s.turn) s.turn.attributes['ordewell.outcome'] = e.reason;
        this.mark(e.type, parent);
        this.finish(s.turn, e.type === 'turn_end' && e.reason === 'failed');
        s.endTurn();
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
        const started = this.open('subagent', { 'gen_ai.operation.name': 'invoke_agent', ...this.model(undefined, e.model) }, parent);
        this.note(started, 'prompts', e.brief);
        s.agents.set(e.subagentId, started);
        break;
      }
      case 'subagent_finished': {
        const ended = s.agents.get(e.subagentId);
        if (ended) {
          ended.attributes['ordewell.outcome'] = e.outcome;
          if (e.digest) this.draft(ended, 'replies')?.replace(e.digest);
        }
        this.mark(e.type, parent, { 'ordewell.outcome': e.outcome });
        this.finish(ended, e.outcome === 'failed');
        s.agents.delete(e.subagentId);
        break;
      }
      case 'research_step': case 'tool_call': {
        const tool = this.open('execute_tool', { 'gen_ai.operation.name': 'execute_tool' }, parent);
        this.note(tool, 'toolName', e.type === 'tool_call' ? e.name : e.toolLabel ?? e.tool);
        this.note(tool, 'toolArguments', e.args);
        s.tools.set(e.type === 'tool_call' ? e.id : e.toolCallId ?? e.tool, tool);
        break;
      }
      case 'research_step_done': case 'tool_result': {
        const [key, success, output] = e.type === 'tool_result' ? [e.id, e.success, e.output] : [e.step.toolCallId ?? e.step.tool, e.step.success, e.step.result];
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
      case 'usage':
        this.usage(e.record, parent, parent);
        break;
      case 'verdict':
        s.root.failed = e.verdict.outcome === 'fail';
        this.mark(e.type, parent, { 'ordewell.outcome': e.verdict.outcome });
        break;
      case 'model_switched':
        this.mark(e.type, parent, this.model(undefined, e.to.model));
        break;
      case 'error':
        this.mark(e.type, parent, {}, undefined, true);
        break;
      case 'approval_settled': case 'approval_decided': case 'approval_request': case 'approval_requested':
      case 'approval_withdrawn': case 'script_run': case 'script_exit': case 'reported':
      case 'compaction': case 'planner_compaction':
        this.mark(e.type, parent);
        break;
    }
  }

  observe(event: TelemetryEvent, ctx: TelemetryContext) {
    this.held = ctx.held ?? this.held;
    if (!this.file && ctx.location) {
      const { baseDir, rootSessionId } = ctx.location;
      this.file = join(sessionDataDir(this.session, baseDir, rootSessionId), 'otel-link.json');
      this.previous ??= previousRoot(this.file);
    }
    switch (event.type) {
      case 'session_closed': this.close(); break;
      case 'generation': case 'planner_turn_started': {
        this.finish(this.resend);
        this.finish(this.planner?.root);
        const model = this.model(ctx.provider, ctx.model);
        const root = this.open(event.type === 'generation' ? 'generation' : 'planner_turn', {
          'gen_ai.operation.name': 'chat', ...model,
        }, undefined, this.resend ?? (event.type === 'planner_turn_started' && event.supervisor ? this.run : undefined));
        this.note(root, 'prompts', event.prompt);
        if (this.resend) this.mark('resend', root, model, this.resend);
        this.resend = undefined;
        this.planner = new Stream(root, model);
        break;
      }
      case 'generation_end': case 'planner_turn_ended':
        if (this.planner) {
          const root = this.planner.root;
          if (event.type === 'planner_turn_ended') {
            root.attributes['ordewell.outcome'] = event.outcome;
            this.mark(event.type, root, { 'ordewell.outcome': event.outcome });
          }
          // A resend may be hours later. Retain just the wait until then.
          if (this.resend) this.active.delete(this.resend);
          this.finish(root, event.type === 'planner_turn_ended' ? event.outcome === 'error' : event.failed);
          if (this.resend) this.active.add(this.resend);
          this.planner = undefined;
        }
        break;
      case 'planner_limit':
        if (this.planner) {
          const root = this.planner.root;
          const limit = this.mark('usage_limit', root);
          if (event.waiting) this.resend = this.open('waiting', event.resumeAt ? { 'ordewell.resume_at': event.resumeAt } : {}, root, limit);
        }
        break;
      case 'runner_limit': {
        const id = event.taskId;
        if (!this.tasks.has(id) && !event.cancelled && !event.retried) this.attempt(id, ctx);
        const task = this.tasks.get(id);
        if (!task) break;
        if (event.cancelled || event.retried) {
          if (event.cancelled && task.wait) this.mark('wait_cancelled', task.wait);
          this.finish(task.wait);
          if (event.cancelled) task.wait = undefined;
        } else if (!task.wait) {
          const limit = this.mark('usage_limit', task.attempt?.root ?? task.root, this.model(event.runner));
          this.finish(task.attempt?.root, true);
          task.attempt = undefined;
          task.wait = this.open('waiting', event.resumeAt ? { 'ordewell.resume_at': event.resumeAt } : {}, task.root, limit);
        }
        break;
      }
      case 'run_start':
        this.finish(this.run);
        this.tasks.clear();
        this.run = this.open('run', {});
        break;
      case 'status_update':
        for (const { id, status } of event.tasks) {
          if (status === 'in_progress' && !this.tasks.get(id)?.wait) this.attempt(id, ctx);
          if (['completed', 'failed', 'skipped'].includes(status)) {
            this.finish(this.tasks.get(id)?.root, status === 'failed');
            this.tasks.delete(id);
          }
        }
        break;
      case 'task_log': {
        const { taskId, events } = event;
        if (!this.tasks.has(taskId) && events.length && events.every(e => LATE.has(e.type))) {
          for (const e of events) if (e.type === 'usage' && this.previous) this.usage(e.record, this.previous);
          break;
        }
        const attempt = this.attempt(taskId, ctx, event.attempt);
        for (const entry of events) this.child(attempt, entry);
        break;
      }
      case 'execution_stopped': case 'execution_complete': case 'run_closed': case 'run_concluded':
        if (this.run) this.mark(event.type, this.run);
        this.finish(this.run, 'summary' in event && event.summary.failed > 0);
        this.run = undefined;
        this.tasks.clear();
        break;
      default:
        if (this.planner) this.child(this.planner, event);
        // A `/compact` spends tokens in no turn: it belongs to the trace before it.
        else if (event.type === 'usage' && this.previous) this.usage(event.record, this.previous);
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

  close() {
    for (const p of this.active) this.finish(p);
  }
}
