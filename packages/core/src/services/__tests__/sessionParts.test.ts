import { describe, expect, it } from 'vitest';
import type { SessionPlanPart } from '../../daemonContract';
import type { ResearchStep, Task } from '../../models/Task';
import type { RunTask, RunView, SerializedConversationMessage, SurfaceTask } from '../SessionMessage';
import { EMPTY_RUN, reduceRun } from '../runView';
import { fillTask, joinConversation, planOfRows, planRows, readPlanPart, runOfRows } from '../sessionParts';

const overTheWire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const task = (id: string, extra: Partial<Task> = {}): SurfaceTask => ({
  id, order: Number(id.slice(1)), title: `Task ${id}`, type: 'ai', description: `What ${id} is for`, dependencies: [], subtasks: [], status: 'pending',
  assignedRunner: 'codex', taskMode: 'build', prompt: `Do ${id} with care.`, ...extra,
} as unknown as SurfaceTask);

/** The run as a session holds it: the plan, then a status update with what only a live attempt knows. */
function runOf(tasks: SurfaceTask[], live: Record<string, Partial<RunTask>> = {}): RunView {
  const run = reduceRun(EMPTY_RUN, { type: 'plan_snapshot', plan: { tasks, taskNumbers: {}, runners: [], generatedAt: '', lastUpdated: '', status: 'approved' } as never });
  const withLive = (list: RunTask[]): RunTask[] => list.map((one) => ({ ...one, ...live[one.id], subtasks: withLive(one.subtasks) }));
  return overTheWire({ ...run, tasks: withLive(run.tasks) });
}

const PLAN = [
  task('t1', { status: 'completed', attempted: true, handoff: { summary: 'Done.', findings: [], findingCount: 0, attempt: 1 }, verdict: { outcome: 'pass', reason: 'It reported it done.', checks: [], decidedAt: 'x' } } as never),
  task('t2', { status: 'awaiting_user', awaitingReason: 'checkpoint' } as never),
  task('t3', { subtasks: [task('t4', { status: 'in_progress' } as never), task('t5')] as never }),
];
const LIVE: Record<string, Partial<RunTask>> = {
  t1: { continuable: true }, t2: { checkpoint: 'Delete them?', isolation: { state: 'running' } as never, idleSince: '2026-01-01T00:00:00.000Z' },
  // What the plan says and the run does not is as much a difference as the reverse.
  t4: { awaitingApproval: 2, prompt: null }, t5: { queued: [{ id: 'q1', text: 'And this', from: 'user' }] as never },
};

describe('a plan and its run told in one row for each task', () => {
  it('gives back both, each task told once', () => {
    const run = runOf(PLAN, LIVE);
    const rows = overTheWire(planRows(PLAN, run.tasks)!);

    expect(planOfRows(rows)).toEqual(overTheWire(PLAN));
    expect(runOfRows(rows)).toEqual(run.tasks);
    expect(JSON.stringify(rows).split('with care').length - 1).toBe(5);
    expect(JSON.stringify(rows).length).toBeLessThan((JSON.stringify(PLAN).length + JSON.stringify(run.tasks).length) * 0.7);
  });

  it('has no rows for a run whose tasks are not the plan\'s, which then goes whole', () => {
    const run = runOf(PLAN);
    expect(planRows(PLAN, run.tasks.slice(1))).toBeNull();
    expect(planRows(PLAN, [run.tasks[1]!, run.tasks[0]!, run.tasks[2]!])).toBeNull();
    expect(planRows([], [])).toEqual([]);
  });
});

describe('a reading of the plan, and the difference that follows it', () => {
  const whole = (tasks: SurfaceTask[], live: Record<string, Partial<RunTask>>, reading: string, base?: { reading: string; ids: string[] }): SessionPlanPart => {
    const run = runOf(tasks, live);
    const rows = planRows(tasks, run.tasks)!.filter(({ task: { id } }) => !base || base.ids.includes(id));
    const rest = Object.fromEntries(Object.entries(run).filter(([key]) => key !== 'tasks')) as Omit<RunView, 'tasks'>;
    return overTheWire({ ok: true, part: 'plan', position: { stream: 'd1', seq: 1 }, reading, rows, ...(base ? { since: base.reading } : {}), order: tasks.map(({ id }) => id), plan: { status: 'approved', runners: [], generatedAt: '', lastUpdated: '' } as never, run: rest });
  };

  it('lays the changed tasks over those it holds, drops those gone and keeps the plan\'s order', () => {
    const first = readPlanPart(null, whole(PLAN, LIVE, 'd1.1'))!;
    const after = [PLAN[2]!, task('t6'), { ...PLAN[0]!, title: 'Renamed' }];
    const next = readPlanPart(first, whole(after, LIVE, 'd1.2', { reading: 'd1.1', ids: ['t1', 't6'] }))!;

    expect(next.reading).toBe('d1.2');
    expect(next.plan.tasks).toEqual(overTheWire(after));
    expect(next.run.tasks).toEqual(runOf(after, LIVE).tasks);
    // What did not change is the very task it was, so a surface draws only what did.
    expect(next.plan.tasks[0]).toBe(first.plan.tasks[2]);
    expect(next.run.tasks[0]).toBe(first.run.tasks[2]);
  });

  it('keeps the order it holds when none is told', () => {
    const first = readPlanPart(null, whole(PLAN, LIVE, 'd1.1'))!;
    const part = whole([{ ...PLAN[0]!, title: 'Renamed' }, PLAN[1]!, PLAN[2]!], LIVE, 'd1.2', { reading: 'd1.1', ids: ['t1'] });
    delete part.order;
    expect(readPlanPart(first, part)!.plan.tasks.map(({ title }) => title)).toEqual(['Renamed', 'Task t2', 'Task t3']);
  });

  it('keeps what is not of a task when the difference leaves it out', () => {
    const first = readPlanPart(null, whole(PLAN, LIVE, 'd1.1'))!;
    const next = readPlanPart(first, { ok: true, part: 'plan', position: { stream: 'd1', seq: 9 }, reading: 'd1.1', since: 'd1.1', rows: [] })!;
    expect(next).toEqual(first);
    expect(readPlanPart(null, { ok: true, part: 'plan', position: { stream: 'd1', seq: 9 }, reading: 'd1.1', rows: [] })).toBeNull();
  });

  it('has nothing to say of a difference from a reading it does not hold: the plan is read whole', () => {
    const first = readPlanPart(null, whole(PLAN, LIVE, 'd1.1'))!;
    const part = whole(PLAN, LIVE, 'd1.9', { reading: 'd1.8', ids: ['t1'] });
    expect(readPlanPart(first, part)).toBeNull();
    expect(readPlanPart(null, part)).toBeNull();
  });
});

describe('a newer part of the conversation joined to the one a screen holds', () => {
  const said = (minute: number, content: string, role: 'user' | 'assistant' = 'user') => ({ role, content, timestamp: `2026-01-01T00:0${minute}:00.000Z` }) as SerializedConversationMessage;
  const step = (minute: number, id: string) => ({ id, tool: 'read_file', args: '', result: '', success: true, outcome: 'success', timestamp: `2026-01-01T00:0${minute}:30.000Z` }) as ResearchStep;

  it('keeps what is older than the part and takes the part for the rest, each once', () => {
    const held = { conversationHistory: [said(1, 'one'), said(2, 'two'), said(3, 'three, as it stood')], researchLog: [step(1, 'a'), step(3, 'b')] };
    const joined = joinConversation(held, { conversationHistory: [said(3, 'three'), said(4, 'four')], researchLog: [step(3, 'b'), step(4, 'c')] }, said(3, '').timestamp);

    expect(joined.conversationHistory!.map(({ content }) => content)).toEqual(['one', 'two', 'three', 'four']);
    expect(joined.researchLog!.map(({ id }) => id)).toEqual(['a', 'b', 'c']);
  });

  it('is judged by where a reply began, as the computer cuts it', () => {
    const reply = { ...said(5, 'long', 'assistant'), runs: [{ text: 'long', startedAt: '2026-01-01T00:02:00.000Z' }] } as SerializedConversationMessage;
    const joined = joinConversation({ conversationHistory: [said(1, 'one'), reply] }, { conversationHistory: [reply, said(6, 'six')] }, '2026-01-01T00:02:00.000Z');
    expect(joined.conversationHistory!.map(({ content }) => content)).toEqual(['one', 'long', 'six']);
  });

  it('has the summary of a condensed transcript once, and first', () => {
    const summary = { ...said(0, 'In short', 'assistant'), kind: 'compaction' } as SerializedConversationMessage;
    const joined = joinConversation({ conversationHistory: [summary, said(1, 'one'), said(2, 'two')] }, { conversationHistory: [summary, said(2, 'two'), said(3, 'three')] }, said(2, '').timestamp);
    expect(joined.conversationHistory!.map(({ content }) => content)).toEqual(['In short', 'one', 'two', 'three']);
  });

  it('takes what is no list from the part', () => {
    const joined = joinConversation({ conversationHistory: [], pendingTurns: [{ text: 'old' }] as never }, { conversationHistory: [], pendingTurns: [{ text: 'new' }] as never }, 'x');
    expect(joined.pendingTurns).toEqual([{ text: 'new' }]);
  });
});

describe('a task of the list filled with what was read of it whole', () => {
  // A later attempt takes the last one's handoff and verdict with it, and the row says so before the task is read again.
  it('takes no handoff nor verdict that the row has lost since', () => {
    const filled = fillTask(task('t1', { status: 'in_progress' } as never), PLAN[0]!);
    expect(filled.handoff).toBeUndefined();
    expect(filled.verdict).toBeUndefined();
    expect(filled.prompt).toBe('Do t1 with care.');
  });
});
