import { randomBytes } from 'node:crypto';
import { baseRunnerOf } from '../services/runnerAccountIds';
import type { PlanStore } from '../services/PlanStore';
import type { OrchestratorObserver } from '../services/TaskOrchestrator';
import { afterAllReader } from '../services/AfterAll';
import { taskRefOf } from '../services/TaskRefs';
import type { TraceSettings } from './otlp';
import { exportRequest, type Ref, type Span } from './protobuf';
import { send } from './sender';

export function traceRun(endpoint: TraceSettings, session: string, store: PlanStore, parentTask?: Ref) {
  if (!endpoint.enabled) return;

  const trace = randomBytes(16);
  const previous = new Map<string, Span>();
  function open(name: string, parent?: Buffer): Span {
    const start = Date.now();
    return { name, trace, span: randomBytes(8), parent, start, end: start, outcome: 'stopped' };
  }
  const root = open('Run');
  if (parentTask) root.links = [parentTask];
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
        const dependency = tasks.get(id);
        return dependency ? [dependency] : [];
      });
      tasks.set(taskId, work);
    }
    const span = open(work.name + ' / ' + attempt, work.span);
    const last = previous.get(taskId);
    if (last) span.links = [last];
    previous.set(taskId, span);
    attempts.push({ taskId, attempt, span, model: task.assignedModel?.modelId });
    live.set(taskId, span);
  };

  const end = async (stopped: boolean, woundDown: Promise<void>): Promise<void> => {
    try {
      root.end = Math.max(root.start, Date.now());
      root.outcome = 'completed';
      for (const [id, work] of tasks) {
        const status = store.get(id)?.status;
        // Work that passed may still wait on the user, as one whose landing met a conflict does.
        if (status && (status === 'completed' || status === 'failed' || status === 'skipped' || work.outcome === 'passed')) work.outcome = status;
        // A failure stands whatever a later task waits on.
        if (root.outcome !== 'failed' && work.outcome !== 'completed' && work.outcome !== 'skipped') root.outcome = work.outcome;
      }
      if (stopped) root.outcome = 'stopped';
      const ended = attempts.map(usageOf);
      // A runner reports its last turn's usage as it winds down, after its attempt ended.
      await woundDown;
      attempts.forEach((a, i) => {
        const late = usageOf(a);
        // Another plan may be loaded by now, with a task of the same id.
        const usage = late?.startedAt === ended[i]?.startedAt ? late : ended[i];
        if (usage) a.span.attributes = {
          'gen_ai.agent.name': baseRunnerOf(usage.runner),
          'gen_ai.request.model': (usage.model ?? a.model)?.split(/[\\/]/).pop(),
          'gen_ai.usage.input_tokens': usage.totals.inputTokens,
          'gen_ai.usage.output_tokens': usage.totals.outputTokens,
        };
      });
      await send(endpoint, exportRequest(session, [root, ...tasks.values(), ...attempts.map(a => a.span)]));
    } catch (err) {
      console.warn('Could not export the trace of a run:', err);
    }
  };
  return { step, end, task: (id: string) => tasks.get(id) };
}
