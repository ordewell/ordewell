import { createTask, type RunnerId, type Task } from '../../../models/Task';
import { storedHandoff, type HandoffEvidence, type StoredHandoff } from '../../../models/Handoff';
import { heldOf } from '../../decisionRecord';
import { PlannerConversation } from '../../PlannerConversation';
import { PromptBlocks, type PlanView } from '../../PromptBlocks';

/**
 * An invented session of the shape long ones have: hundreds of finished tasks
 * behind a few open ones, tasks added and finished turn after turn. Nothing in
 * it comes from a real session.
 */

const FINISHED = 739;
const OPEN = 21;
const TURNS = 109;
const START = Date.parse('2026-01-01T00:00:00Z');

const AREAS = ['the export page', 'the invoice list', 'the sign-in form', 'the search index', 'the mail queue', 'the report builder', 'the settings screen'];
const WORK = ['Build: show totals on', 'Review: the change to', 'Fix: a slow first load of', 'Investigate: stale rows in', 'Test: keyboard use of'];

const idOf = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const titleOf = (n: number): string => `${WORK[n % WORK.length]} ${AREAS[n % AREAS.length]}, part ${n}`;

const taskAt = (n: number, over: Partial<Task> = {}): Task => createTask({
  id: idOf(n), order: n, title: titleOf(n), prompt: 'x', assignedRunner: 'claude-code', taskMode: 'acceptEdits', sliceType: 'AFK',
  assignedModel: { modelId: 'a-model', modelLabel: 'A model', thinkingEffort: 'high' },
  dependencies: n > 2 ? [idOf(n - 1), idOf(n - 2)] : [], ...over,
});

const passed = (task: Task, minute: number): Task =>
  ({ ...task, status: 'completed', verdict: { outcome: 'pass', reason: 'Verified.', checks: [], decidedAt: new Date(START + minute * 60_000).toISOString() } });

/** The plan at each turn: two of three turns finish a task and start the next, every third adds two. */
export function longPlan(): Task[][] {
  let tasks = Array.from({ length: FINISHED + OPEN }, (_, i) => {
    const n = i + 1;
    return n <= FINISHED ? passed(taskAt(n), n) : taskAt(n, { status: n <= FINISHED + 4 ? 'in_progress' : 'pending' });
  });
  const turns = [tasks];
  for (let turn = 1; turn < TURNS; turn++) {
    if (turn % 3 === 0) tasks = [...tasks, taskAt(tasks.length + 1), taskAt(tasks.length + 2)];
    else {
      // The later of the running ones ends first now and then, so the order they end in is not the plan's.
      const running = tasks.filter((t) => t.status === 'in_progress');
      const ends = running[turn % 2 === 0 ? 0 : running.length - 1].id;
      const starts = tasks.find((t) => t.status === 'pending')?.id;
      tasks = tasks.map((t) => (t.id === ends ? passed(t, FINISHED + turn) : t.id === starts ? { ...t, status: 'in_progress' as const } : t));
    }
    turns.push(tasks);
  }
  return turns;
}

/** What each turn's message says of the plan, as `PromptBlocks` sends it over `PlannerConversation`'s own view. */
export function planTexts(turns: readonly Task[][]): string[] {
  let tasks = turns[0];
  const runners: RunnerId[] = ['claude-code'];
  const host = {
    plan: () => ({ tasks }),
    tasks: () => tasks,
    catalog: () => ({ modes: { 'claude-code': ['build'] }, models: {}, runners }),
    startWaits: () => [],
    isExecuting: () => true,
    aiService: () => ({ plannerToolsAttached: () => true }),
  };
  const conversation = new PlannerConversation(host as unknown as ConstructorParameters<typeof PlannerConversation>[0]);
  const view = () => (conversation as unknown as { planView(): PlanView }).planView();
  const blocks = new PromptBlocks({ catalog: () => null, plan: view, compactions: () => 0, record: () => [], seeded: () => heldOf([]), skills: () => ({ loaded: [], replayed: [], message: [], called: [] }) });
  return turns.map((now) => {
    tasks = now;
    const said = blocks.next();
    said.heard();
    return said.blocks.join('\n');
  });
}

/** A handoff as a careful task leaves one: eight findings, each with where to check it. */
export function longHandoff(): StoredHandoff {
  const evidence = (n: number): HandoffEvidence[] => [
    { kind: 'file', path: `packages/app/src/orders/exportQueue${n}.ts`, line: 40 + n, resolved: true },
    { kind: 'file', path: `packages/app/src/orders/__tests__/exportQueue${n}.test.ts` },
    { kind: 'commit', sha: 'abcdef1234567890abcdef1234567890abcdef12', resolved: true },
  ];
  return storedHandoff({
    summary: 'The export queue drops nothing now: a row is marked sent only once the file is written. '.repeat(6).trim(),
    findings: Array.from({ length: 8 }, (_, i) => ({
      severity: i < 2 ? 'major' as const : 'info' as const, title: `The queue of kind ${i + 1} keeps its rows until they are written`,
      detail: 'Marked before the write, a row was lost when the disk was full. It is marked after it now.', evidence: evidence(i + 1),
    })),
    artifacts: evidence(9),
    report: 'The long form.',
  })!;
}
