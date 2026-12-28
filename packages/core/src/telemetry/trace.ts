import { createHash, randomBytes } from 'node:crypto';
import type { LegacyPlanState } from '../models/Task';
import type { PlanStore } from '../services/PlanStore';
import type { OrchestratorObserver } from '../services/TaskOrchestrator';
import { afterAllReader } from '../services/AfterAll';
import { taskRefOf } from '../services/TaskRefs';
import { parseOtlp } from './otlp';
import { exportRequest, type Ref, type Span } from './protobuf';
import { send } from './sender';

// Permanent task numbers make every name unique within its run, even after a reload.
function ref(trace: Buffer, name: string) {
  return { trace, span: createHash('sha256').update(trace).update(name).digest().subarray(0, 8) };
}

export function traceRun(raw: string, session: string, store: PlanStore, plan: LegacyPlanState, parentTask?: Ref) {
  const endpoint = parseOtlp(raw);
  if (!endpoint || typeof endpoint === 'string') return;

  const trace = randomBytes(16);
  const run = trace.toString('hex');
  const prior = plan.trace?.session === session ? plan.trace : undefined;
  const history = { ...prior?.tasks };
  function open(name: string, parent?: Buffer): Span {
    const start = Date.now();
    return { name, ...ref(trace, name), parent, start, end: start, outcome: 'stopped' };
  }
  const root = open('Run');
  root.links = prior ? [ref(Buffer.from(prior.run, 'hex'), 'Run')] : [];
  if (parentTask) root.links.push(parentTask);
  const tasks = new Map<string, Span>();
  const attempts: { taskId: string; attempt: number; span: Span; model?: string }[] = [];
  const usageOf = ({ taskId, attempt }: { taskId: string; attempt: number }) => store.get(taskId)?.attemptUsage?.find(u => u.attempt === attempt);
  const live = new Map<string, Span>();

  function nameOf(id: string) {
    const [order, ...rest] = taskRefOf(store.planTasks, id)!.slice(1).split('.');
    return ['T' + order.padStart(4, '0'), ...rest].join('.');
  }

  const step: OrchestratorObserver['onAttemptStep'] = ({ taskId, attempt, ending }) => {
    let work = tasks.get(taskId);
    if (ending) {
      const current = live.get(taskId);
      if (work && current) {
        // The clock may be set back while it runs.
        work.end = current.end = Math.max(current.start, Date.now());
        work.outcome = current.outcome = ending;
        live.delete(taskId);
      }
      return;
    }
    const task = store.get(taskId);
    if (!task) return;
    if (!work) {
      work = open(nameOf(taskId), root.span);
      work.links = afterAllReader(store.planTasks)(task).flatMap(id => {
        if (!store.get(id)) return [];
        const name = nameOf(id);
        const last = history[name];
        return last ? [ref(Buffer.from(last[0], 'hex'), name)] : [];
      });
      tasks.set(taskId, work);
    }
    const span = open(work.name + ' / ' + attempt, work.span);
    const previous = history[work.name];
    if (previous?.[1] === attempt - 1) span.links = [ref(Buffer.from(previous[0], 'hex'), work.name + ' / ' + (attempt - 1))];
    history[work.name] = [run, attempt];
    attempts.push({ taskId, attempt, span, model: task.assignedModel?.modelId });
    live.set(taskId, span);
  };

  /** False when the receiver did not take the trace, so nothing later links to it. */
  const end = async (stopped: boolean, woundDown: Promise<void>): Promise<boolean> => {
    root.end = Math.max(root.start, Date.now());
    root.outcome = 'completed';
    for (const [id, work] of tasks) {
      const status = store.get(id)?.status;
      // Work that passed may still wait on the user, as one whose landing met a conflict does.
      if (status && (status === 'completed' || status === 'failed' || status === 'skipped' || work.outcome === 'passed')) work.outcome = status;
      if (work.outcome !== 'completed' && work.outcome !== 'skipped') root.outcome = work.outcome;
    }
    if (stopped) root.outcome = 'stopped';
    plan.trace = { session, run, tasks: history };
    const ended = attempts.map(usageOf);
    let sent = false;
    try {
      // A runner reports its last turn's usage as it winds down, after its attempt ended.
      await woundDown;
      attempts.forEach((a, i) => {
        const late = usageOf(a);
        // Another plan may be loaded by now, with a task of the same id.
        const usage = late?.startedAt === ended[i]?.startedAt ? late : ended[i];
        if (usage) a.span.attributes = {
          'gen_ai.provider.name': usage.runner,
          'gen_ai.request.model': (usage.model ?? a.model)?.split(/[\\/]/).pop(),
          'gen_ai.usage.input_tokens': usage.totals.inputTokens,
          'gen_ai.usage.output_tokens': usage.totals.outputTokens,
        };
      });
      sent = await send(endpoint, exportRequest(session, [root, ...tasks.values(), ...attempts.map(a => a.span)]));
    } catch (err) {
      console.warn('Could not export the trace of a run:', err);
    }
    if (!sent && plan.trace?.run === run) plan.trace = prior;
    return sent;
  };
  return { step, end, task: (id: string) => tasks.get(id) };
}
