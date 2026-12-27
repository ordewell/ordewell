import { join } from 'node:path';
import type { SessionMessage } from '../services/SessionMessage';
import type { TaskLogEvent } from '../models/TaskLog';
import { sessionDataDir } from '../utils/sessionStore';
import type { TaskLogLocation } from '../utils/taskLogStore';
import { previousRoot, rememberRoot } from './links';
import { now, point, ref, type Fields, type Point, type Ref } from './point';

export type TelemetryEvent = SessionMessage | { type: 'run_start' | 'session_closed' | 'generation_end' }
  | { type: 'generation'; prompt: string }
  | { type: 'planner_limit'; waiting: boolean; resumeAt?: string }
  | { type: 'runner_limit'; taskId: string; runner: string; resumeAt?: string | null; cancelled?: boolean; retried?: boolean };
export interface TelemetryContext {
  provider?: string;
  model?: string;
  location?: TaskLogLocation;
  task?: (id: string) => { runner?: string; model?: string; attempt?: number };
}

class Stream {
  turn?: Point;
  agents = new Map<string, Point>();
  tools = new Map<string, Point>();
  constructor(readonly root: Point, readonly model: Fields) {}
}
interface Task {
  root: Point;
  attempt?: Stream;
  wait?: Point;
}

export class Chain {
  private planner?: Stream;
  private resend?: Point;
  private run?: Point;
  private tasks = new Map<string, Task>();
  private active = new Set<Point>();
  private file?: string;
  private previous?: Ref;

  constructor(private session: string, private send: (p: Point) => void) {}

  private open(name: string, attrs: Fields, parent?: Point, cause?: Ref) {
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
    this.active.add(p);
    return p;
  }

  private finish(p?: Point, failed = false) {
    if (!p || !this.active.delete(p)) return;
    for (const child of this.active) if (child.parent?.spanId === p.spanId) this.finish(child);
    p.failed ||= failed;
    p.end = now();
    this.send(p);
  }

  private mark(name: string, parent: Point, attrs: Fields = {}, cause?: Ref) {
    const p = this.open(name, attrs, parent, cause);
    p.logOnly = !['usage_limit', 'resume', 'resend', 'wait_cancelled'].includes(name);
    this.finish(p);
    return ref(p);
  }

  private model(provider?: string, model?: string): Fields {
    return {
      ...(provider && { 'gen_ai.provider.name': provider }),
      ...(model && { 'gen_ai.request.model': model }),
    };
  }

  private attempt(id: string, ctx: TelemetryContext, number?: number) {
    const info = ctx.task?.(id);
    const n = number || info?.attempt;
    let task = this.tasks.get(id);
    if (!task) {
      this.run ??= this.open('run', {});
      task = { root: this.open('task', { 'ordewell.task.id': id }, this.run) };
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

  private child(s: Stream, e: SessionMessage | TaskLogEvent) {
    const agent = 'subagentId' in e ? e.subagentId : undefined;
    const parent = (agent && s.agents.get(agent)) || s.turn || s.root;
    switch (e.type) {
      case 'turn_start': case 'command':
        this.finish(s.turn);
        s.tools.clear();
        s.agents.clear();
        s.turn = this.open('runner_turn', { ...s.model, 'gen_ai.operation.name': 'chat' }, s.root);
        break;
      case 'turn_end': case 'runner_ended':
        if (e.type === 'turn_end' && s.turn) s.turn.attributes['ordewell.outcome'] = e.reason;
        this.mark(e.type, parent);
        this.finish(s.turn, e.type === 'turn_end' && e.reason === 'failed');
        s.turn = undefined;
        s.tools.clear();
        s.agents.clear();
        break;
      case 'subagent_started':
        s.agents.set(e.subagentId, this.open('subagent', {
          'gen_ai.operation.name': 'invoke_agent', ...this.model(undefined, e.model),
        }, parent));
        break;
      case 'subagent_finished':
        this.mark(e.type, parent, { 'ordewell.outcome': e.outcome });
        this.finish(s.agents.get(e.subagentId), e.outcome === 'failed');
        s.agents.delete(e.subagentId);
        break;
      case 'research_step': case 'tool_call': {
        const key = e.type === 'tool_call' ? e.id : e.toolCallId ?? '';
        s.tools.set(key, this.open('execute_tool', { 'gen_ai.operation.name': 'execute_tool' }, parent));
        break;
      }
      case 'research_step_done': case 'tool_result': {
        const key = e.type === 'tool_result' ? e.id : e.step.toolCallId ?? '';
        const success = e.type === 'tool_result' ? e.success : e.step.success;
        const tool = s.tools.get(key);
        if (tool) tool.attributes['ordewell.success'] = success;
        this.mark('tool_result', tool ?? parent, { 'ordewell.success': success });
        this.finish(tool, !success);
        s.tools.delete(key);
        break;
      }
      case 'verdict':
        s.root.failed = e.verdict.outcome === 'fail';
        this.mark(e.type, parent, { 'ordewell.outcome': e.verdict.outcome });
        break;
      case 'model_switched':
        this.mark(e.type, parent, this.model(undefined, e.to.model));
        break;
      case 'approval_settled': case 'approval_decided': case 'approval_request': case 'approval_requested':
      case 'approval_withdrawn': case 'error': case 'script_run': case 'script_exit': case 'reported':
      case 'compaction': case 'planner_compaction':
        this.mark(e.type, parent);
        break;
    }
  }

  observe(event: TelemetryEvent, ctx: TelemetryContext) {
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
          this.finish(root, event.type === 'planner_turn_ended' && event.outcome === 'error');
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
        const attempt = this.attempt(event.taskId, ctx, event.attempt);
        for (const entry of event.events) this.child(attempt, entry);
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
    }
  }

  close() {
    for (const p of this.active) this.finish(p);
  }
}
