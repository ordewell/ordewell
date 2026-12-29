import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_RUN } from '@ordewell/core/plan-utils';
import type { ChildPlanEntry, Escalation, PlanListFilter, RunView, Task } from '@ordewell/core';
import { ChatBridgeContext, type ChatBridge } from '../../../bridge';
import { DelegationOfferedContext } from '../../delegationOffered';
import { OpenNeedsYouContext, PlanFilterContext } from '../../planFilter';
import { RowAnswersContext, type RowAnswers } from '../RowAnswer';
import PlanCardGroup from '../PlanCardGroup';

const task = (id: string, order: number, over: Partial<Task> = {}): Task => ({ id, order, title: id, description: '', type: 'ai', status: 'pending', dependencies: [], subtasks: [], assignedRunner: 'claude-code', taskMode: 'build', ...over }) as Task;
const sub = (id: string, order: number, over: Partial<Task> = {}): Task => task(id, order, { type: 'delegated', goal: id, status: 'in_progress', ...over });
const entry = (sessionId: string, over: Partial<ChildPlanEntry> = {}): ChildPlanEntry => ({ sessionId, node: `root/${sessionId}`, parent: 'root', taskId: sessionId, title: sessionId, depth: 1, state: 'working', ...over });

const TASKS = [task('done', 1, { status: 'completed' }), sub('sub-done', 2, { status: 'completed' }), task('works', 3, { status: 'in_progress' }), sub('sub-works', 4), sub('sub-asks', 5), task('fails', 6, { status: 'failed' }), task('later', 7), sub('sub-later', 8, { status: 'pending' })];
const TREE = [entry('sub-works'), entry('sub-asks'), entry('deep', { parent: 'sub-asks', depth: 2, leftToPerson: ['q'] })];

const wait = (id: string, kind: Escalation['kind'], over: Partial<Escalation> = {}): Escalation => ({ id: `${kind}:${id}`, kind, task: { id, ref: `#${id}`, title: id }, reason: '', options: [], ...over });
/** What the daemon lists for these: every failure and question of the plan's own, and what the plans below left. */
const waitsOf = (tasks: readonly Task[], tree: readonly ChildPlanEntry[]): Escalation[] => [
  ...tasks.flatMap((one): Escalation[] => [...(one.status === 'failed' ? [wait(one.id, 'failed')] : one.status === 'awaiting_user' ? [wait(one.id, 'checkpoint')] : []), ...waitsOf(one.subtasks, [])]),
  ...tree.flatMap((one) => (one.leftToPerson ?? []).map((id) => wait(id, 'checkpoint', { plan: { sessionId: one.sessionId, node: '1', titles: [one.title] } }))),
];

interface PlanProps { filter?: PlanListFilter; tasks?: Task[]; tree?: ChildPlanEntry[]; waits?: Escalation[]; run?: Partial<RunView>; rows?: boolean; post?: ChatBridge['post']; answers?: RowAnswers; onNeedsYou?: () => void; onOpenPlan?: (id: string, taskId?: string) => void; onRetry?: (id: string) => void; onOpenLog?: (id: string) => void; onAddTask?: () => void; onSendMessage?: () => void }
function Plan({ filter, tasks = TASKS, tree = TREE, waits = waitsOf(tasks, tree), run, rows = true, post, answers, onNeedsYou, ...on }: PlanProps) {
  const listeners = React.useMemo(() => new Set<(message: never) => void>(), []);
  const bridge = React.useMemo(() => ({ post: (message: never) => { post?.(message); }, subscribe: (listener: (message: never) => void) => { listeners.add(listener); return () => listeners.delete(listener); } }) as unknown as ChatBridge, [post, listeners]);
  return <ChatBridgeContext.Provider value={bridge}><DelegationOfferedContext.Provider value><PlanFilterContext.Provider value={filter}><OpenNeedsYouContext.Provider value={onNeedsYou ?? null}><RowAnswersContext.Provider value={answers ?? null}>
    <PlanCardGroup rows={rows} tasks={tasks} run={{ ...EMPTY_RUN, tasks, escalations: waits, ...run } as unknown as RunView} models={[]} tree={tree} onOpenChild={() => undefined} onSendMessageNow={() => undefined} {...on} />
  </RowAnswersContext.Provider></OpenNeedsYouContext.Provider></PlanFilterContext.Provider></DelegationOfferedContext.Provider></ChatBridgeContext.Provider>;
}
const words = (id: string) => document.querySelector(`[data-task-id="${id}"] .task-row-status-text`)?.textContent ?? '';
const drawn = () => [...document.querySelectorAll<HTMLElement>('[data-task-id]')].map((row) => row.dataset.taskId);
const heads = () => screen.queryAllByRole('heading', { level: 3 }).map((head) => head.textContent?.replace(/^[▸▾] /, ''));

describe('one list under four headings', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('draws each task once, a subplanner in its own group, and nothing of what is done until asked', () => {
    render(<Plan />);
    expect(heads()).toEqual(['Needs you 2', 'Running 3 · 1 under Needs you', 'Next 2', 'Done 2']);
    expect(drawn()).toEqual(['sub-asks', 'fails', 'sub-works', 'works', 'later', 'sub-later']);
    fireEvent.click(screen.getByRole('button', { name: /Done 2/ }));
    expect(drawn().slice(-2)).toEqual(['sub-done', 'done']);
  });

  it.each([
    ['needs-you', ['sub-asks', 'fails']], ['running', ['sub-asks', 'sub-works', 'works']], ['next', ['later', 'sub-later']], ['done', ['sub-done', 'done']], ['subplanners', ['sub-asks', 'sub-works', 'sub-later', 'sub-done']],
  ] as const)('narrows to %s, subplanners with the rest', (filter, ids) => {
    render(<Plan filter={filter} />);
    expect(drawn()).toEqual(ids);
  });

  it('says in a few words that a choice is empty', () => {
    render(<Plan filter="done" tasks={[task('works', 1, { status: 'in_progress' })]} />);
    expect(screen.getByRole('status').textContent).toBe('Nothing is done yet.');
  });

  it('shows what runs in a family that needs the person, under its row and under Running', () => {
    const family = [task('p', 1, { status: 'in_progress', subtasks: [task('q', 1, { status: 'awaiting_user', awaitingReason: 'checkpoint' }), task('w', 2, { status: 'in_progress' })] })];
    const { rerender } = render(<Plan tasks={family} tree={[]} />);
    const subs = () => [...document.querySelectorAll<HTMLElement>('[data-subtask-id]')].map((row) => row.dataset.subtaskId);
    expect(heads()).toEqual(['Needs you 1', 'Running 2 · under Needs you']);
    expect(subs()).toEqual(['q', 'w']);
    rerender(<Plan tasks={family} tree={[]} filter="running" />);
    expect([drawn(), subs()]).toEqual([['p'], ['q', 'w']]);
  });

  it('leaves the focus on the line that says a choice is empty, once its last row has gone', () => {
    const { rerender } = render(<Plan filter="running" tasks={[task('works', 1, { status: 'in_progress' })]} />);
    document.querySelector<HTMLElement>('.task-heading')!.focus();
    vi.useFakeTimers();
    act(() => { vi.advanceTimersByTime(2_000); });
    rerender(<Plan filter="running" tasks={[task('works', 1, { status: 'completed' })]} />);
    expect(document.activeElement).toBe(screen.getByRole('status'));
  });

  it('offers no new task under a filter', () => {
    const { rerender } = render(<Plan onAddTask={() => undefined} />);
    expect(screen.queryByText('+ Add task')).not.toBeNull();
    rerender(<Plan filter="done" onAddTask={() => undefined} />);
    expect(screen.queryByText('+ Add task')).toBeNull();
  });

  it('marks a card that asks, itself or in a plan below, and no other', () => {
    render(<Plan rows={false} tasks={[sub('sub-asks', 1), task('ask', 2, { status: 'awaiting_user', awaitingReason: 'checkpoint' }), task('works', 3, { status: 'in_progress' })]} />);
    const mark = (id: string) => document.querySelector(`[data-task-id="${id}"] .task-check`)!;
    expect(['sub-asks', 'ask', 'works'].map((id) => mark(id).classList.contains('asks'))).toEqual([true, true, false]);
    expect(mark('ask').getAttribute('aria-label')).toBe('Needs you');
  });

  it('unfolds the plans below a subplanner, and goes to the question one of them left', () => {
    const onOpenPlan = vi.fn();
    render(<Plan onOpenPlan={onOpenPlan} />);
    expect(screen.queryByRole('list', { name: 'Subplanners of sub-asks' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Subplanners of sub-asks, 1' }));
    fireEvent.click(within(screen.getByRole('list', { name: 'Subplanners of sub-asks' })).getByRole('button', { name: /^Open subplanner deep/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Answer in deep' }));
    expect(onOpenPlan.mock.calls).toEqual([['deep', 'q'], ['deep', 'q']]);
  });

  it('keeps a stage heading and the plan\'s order while nothing has started', () => {
    render(<Plan tasks={[task('a', 1), task('b', 2, { dependencies: ['a'] })]} tree={[]} />);
    expect(heads()).toEqual(['Stage 1', 'Stage 2']);
  });

  it('holds a row where it is under the pointer, then moves it with the focus and its open card', () => {
    vi.useFakeTimers();
    const before = [task('a', 1, { status: 'in_progress' }), task('b', 2)];
    const { rerender } = render(<Plan tasks={before} />);
    const heading = screen.getByRole('button', { name: /^#1 a/ });
    fireEvent.click(heading);
    heading.focus();
    fireEvent.pointerMove(heading);
    rerender(<Plan tasks={[{ ...before[0]!, status: 'completed' }, { ...before[1]!, status: 'in_progress' }]} />);
    expect(drawn()).toEqual(['a', 'b']);
    act(() => { vi.advanceTimersByTime(2_000); });
    // Done is folded, and the card being read stays.
    expect(drawn()).toEqual(['b', 'a']);
    expect(document.activeElement).toBe(heading);
    expect(heading.getAttribute('aria-expanded')).toBe('true');
  });

  it('lets a new question through while a person writes in another row, which stays where it is', () => {
    vi.useFakeTimers();
    const before = [task('a', 1, { status: 'in_progress' }), task('b', 2, { status: 'in_progress' }), task('c', 3)];
    const { rerender } = render(<Plan tasks={before} tree={[]} onSendMessage={() => undefined} />);
    fireEvent.click(screen.getByRole('button', { name: /^#1 a/ }));
    const field = screen.getByPlaceholderText('Message the task…');
    field.focus();
    fireEvent.keyDown(field, { key: 'x' });
    rerender(<Plan tasks={[{ ...before[0]!, status: 'awaiting_user', awaitingReason: 'input' }, { ...before[1]!, status: 'awaiting_user', awaitingReason: 'checkpoint' }, before[2]!]} tree={[]} onSendMessage={() => undefined} />);
    expect(heads()).toEqual(['Needs you 2', 'Running 0', 'Next 1']);
    expect(drawn()).toEqual(['b', 'a', 'c']);
    expect(document.activeElement).toBe(field);
    act(() => { field.blur(); vi.advanceTimersByTime(2_000); });
    expect(heads()).toEqual(['Needs you 2', 'Next 1']);
    expect(drawn()).toEqual(['a', 'b', 'c']);
  });

  it('holds the row a person writes in while the plan gains a task', () => {
    const before = [task('a', 1, { status: 'in_progress' }), task('b', 2, { status: 'in_progress' })];
    const { rerender } = render(<Plan tasks={before} tree={[]} onSendMessage={() => undefined} />);
    fireEvent.click(screen.getByRole('button', { name: /^#1 a/ }));
    screen.getByPlaceholderText('Message the task…').focus();
    rerender(<Plan tasks={[{ ...before[0]!, status: 'in_progress', idleSince: new Date(0).toISOString() } as Task, before[1]!, task('new', 3)]} tree={[]} onSendMessage={() => undefined} />);
    expect(drawn()).toEqual(['a', 'b', 'new']);
  });

  it('leaves the focus on the row whose button has done its work', () => {
    const plan = [task('f0', 1, { status: 'failed' }), task('f', 2, { status: 'failed' })];
    const { rerender } = render(<Plan tasks={plan} tree={[]} onRetry={() => undefined} />);
    screen.getByRole('button', { name: 'Retry f' }).focus();
    rerender(<Plan tasks={[plan[0]!, { ...plan[1]!, status: 'in_progress' }]} tree={[]} onRetry={() => undefined} />);
    expect(document.activeElement?.closest<HTMLElement>('[data-task-id]')?.dataset.taskId).toBe('f');
    // The same where the row stays where it was.
    const alone = [task('s', 1, { status: 'in_progress', subtasks: [task('s1', 1, { status: 'failed' }), task('s2', 2, { status: 'failed' })] })];
    rerender(<Plan tasks={alone} tree={[]} onRetry={() => undefined} />);
    screen.getByRole('button', { name: 'Retry s2' }).focus();
    rerender(<Plan tasks={[{ ...alone[0]!, subtasks: [alone[0]!.subtasks[0]!, { ...alone[0]!.subtasks[1]!, status: 'completed' }] }]} tree={[]} onRetry={() => undefined} />);
    expect(document.activeElement?.closest<HTMLElement>('[data-task-id]')?.dataset.taskId).toBe('s');
  });

  it('brings every plan of a long branch, also where the computer does not say more of them', () => {
    const many = Array.from({ length: 45 }, (_, i) => entry(`n${i}`, { parent: 'sub-works', depth: 2 }));
    render(<Plan tree={[entry('sub-works'), ...many]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Subplanners of sub-works, 45' }));
    const lines = () => screen.getAllByRole('button', { name: /^Open subplanner n/ }).length;
    expect(lines()).toBe(30);
    fireEvent.click(screen.getByRole('button', { name: 'Show more: 15 left' }));
    expect(lines()).toBe(45);
  });

  it('takes the arrow keys through the subtasks shown under a row', () => {
    render(<Plan tasks={[task('p', 1, { status: 'in_progress', subtasks: [task('s', 1, { status: 'in_progress' })] }), task('q', 2, { status: 'in_progress' })]} tree={[]} />);
    const [p, s, q] = [/^#1 p/, /^#1\.1 s/, /^#2 q/].map((name) => screen.getByRole('button', { name }));
    p!.focus();
    fireEvent.keyDown(p!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(s);
    fireEvent.keyDown(s!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(q);
    fireEvent.keyDown(q!, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(s);
  });

  it('says before anything ran that the run could not start, with the plan under it', () => {
    render(<Plan tasks={[task('a', 1), task('b', 2, { dependencies: ['a'] })]} tree={[]} waits={[wait('', 'blocked-run', { task: undefined })]} />);
    expect(heads()).toEqual(['Needs you 1', 'Next 2']);
    expect(document.querySelector('.plan-run-wait')).toBeTruthy();
  });

  it('keeps an open card as it was when the plan starts', () => {
    const plan = [task('a', 1, { prompt: 'Do it' }), task('b', 2, { dependencies: ['a'] })];
    const { rerender } = render(<Plan tasks={plan} tree={[]} />);
    fireEvent.click(screen.getByRole('button', { name: /^#1 a/ }));
    fireEvent.click(screen.getByRole('button', { name: /^Prompt/ }));
    const card = document.querySelector('[data-task-id="a"]');
    rerender(<Plan tasks={[{ ...plan[0]!, status: 'in_progress' }, plan[1]!]} tree={[]} />);
    expect(heads()).toEqual(['Running 1', 'Next 1']);
    expect(document.querySelector('[data-task-id="a"]')).toBe(card);
    expect(screen.getByRole('button', { name: /Prompt/ }).getAttribute('aria-expanded')).toBe('true');
  });
});

describe('what a row and its group say', () => {
  it('says no word its heading has said, and keeps what adds something', () => {
    render(<Plan tasks={[
      task('asks', 1, { status: 'awaiting_user', awaitingReason: 'conflict' }), task('works', 2, { status: 'in_progress' }), task('quiet', 3, { status: 'in_progress', idleSince: new Date(Date.now() - 12 * 60_000).toISOString() } as Partial<Task>),
      task('next', 4), task('behind', 5, { dependencies: ['works'] }), task('fails', 6, { status: 'failed' }), sub('sub-asks', 7),
    ]} waits={[wait('asks', 'conflict'), wait('fails', 'failed'), wait('q', 'checkpoint', { plan: { sessionId: 'deep', node: '1/1', titles: [] } })]} />);
    expect(['asks', 'works', 'quiet', 'next', 'behind', 'fails', 'sub-asks'].map(words)).toEqual(['Merge conflict', '', 'quiet for 12 min', '', 'Waits for #2', 'Failed', 'in deep']);
    // Its name still says it, to whoever hears the row without its heading.
    expect(screen.getByRole('button', { name: '#2 works, running' })).toBeTruthy();
  });

  it('shows how far a task with subtasks is, and the ones that run under it', () => {
    const parent = task('p', 1, { status: 'in_progress', subtasks: [task('a', 1, { status: 'completed' }), task('b', 2, { status: 'in_progress' }), task('c', 3)] });
    render(<Plan filter="running" tasks={[parent]} />);
    const row = document.querySelector<HTMLElement>('[data-task-id="p"]')!;
    expect(row.querySelector('.plan-progress')?.textContent).toBe('1 of 3');
    expect([...row.querySelectorAll<HTMLElement>('[data-subtask-id]')].map(({ dataset }) => dataset.subtaskId)).toEqual(['b']);
    expect(within(row).getByRole('button', { name: '#1.2 b, running' })).toBeTruthy();
  });

  it('keeps a failure of a finished task\'s subtask in sight, with its Retry', () => {
    const onRetry = vi.fn();
    render(<Plan tasks={[task('p', 1, { status: 'completed', subtasks: [task('s', 1, { status: 'failed' })] })]} tree={[]} onRetry={onRetry} />);
    expect(heads()).toEqual(['Needs you 1']);
    fireEvent.click(screen.getByRole('button', { name: 'Retry s' }));
    expect(onRetry).toHaveBeenCalledWith('s');
  });

  it('says how many questions one row holds, and counts each in the heading', () => {
    const tree = [entry('sub-asks', { leftToPerson: ['q', 'r'] })];
    render(<Plan tasks={[sub('sub-asks', 1)]} tree={tree} />);
    expect(heads()).toEqual(['Needs you 2', 'Running 1 · under Needs you']);
    expect(words('sub-asks')).toBe('2 questions');
  });

  it('has a line for what waits and is no task\'s, whose Answer opens the list of what needs the person', () => {
    const onNeedsYou = vi.fn();
    const waits = [wait('', 'merge-all', { task: undefined }), wait('', 'planner', { task: undefined })];
    const post = vi.fn();
    const { rerender } = render(<Plan tasks={[task('a', 1, { status: 'completed' })]} waits={waits} onNeedsYou={onNeedsYou} post={post} />);
    expect(heads()).toEqual(['Needs you 2', 'Done 1']);
    expect(screen.getByText('The run is waiting to be merged')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Answer: The planner is waiting on you' }));
    expect(onNeedsYou).toHaveBeenCalledOnce();
    // The merge is asked for by its own name, and by the same question as anywhere.
    fireEvent.click(screen.getByRole('button', { name: 'Merge all: The run is waiting to be merged' }));
    expect(post).toHaveBeenLastCalledWith({ type: 'isolationAction', action: 'merge' });
    expect(onNeedsYou).toHaveBeenCalledOnce();
    rerender(<Plan filter="needs-you" tasks={[task('a', 1, { status: 'completed' })]} waits={waits} />);
    expect(screen.getByText('The run is waiting to be merged')).toBeTruthy();
    expect(screen.queryByText('Nothing needs you.')).toBeNull();
    rerender(<Plan filter="done" tasks={[task('a', 1, { status: 'completed' })]} waits={waits} />);
    expect(screen.queryByText('The run is waiting to be merged')).toBeNull();
  });

  it('says on Done how many wait for merge, only while some do', () => {
    const over = { status: 'completed', isolation: { state: 'integrated' } } as Partial<Task>;
    const { rerender } = render(<Plan tasks={[task('a', 1, over), task('b', 2, over), task('c', 3)]} tree={[]} run={{ handoff: {} as RunView['handoff'] }} />);
    expect(heads()).toEqual(['Next 1', 'Done 2 · 2 wait for merge']);
    rerender(<Plan tasks={[task('a', 1, over), task('c', 3)]} tree={[]} />);
    expect(heads()).toEqual(['Next 1', 'Done 1']);
  });

  it('keeps the failed mark on what a planner is on', () => {
    render(<Plan tasks={[task('f', 1, { status: 'failed' })]} waits={[wait('f', 'failed', { withPlanner: true })]} />);
    expect(heads()).toEqual(['Running 1']);
    expect(words('f')).toBe('Failed, its planner is on it');
    expect(document.querySelector('[data-task-id="f"] .ow-status')?.getAttribute('data-status')).toBe('failed');
    expect(document.querySelector('.plan-head-segment')?.getAttribute('data-status')).toBe('failed');
  });
});

describe('answering on the row', () => {
  const asked = (id: string, order: number, over: Partial<Task> = {}): Task => task(id, order, { status: 'awaiting_user', awaitingReason: 'checkpoint', attempted: true, ...over, ...({ checkpoint: `May ${id}?` } as object) });
  const keep = (give = vi.fn()): RowAnswers => {
    const drafts = new Map<string, ReturnType<RowAnswers['draft']>>();
    return { given: () => false, refusal: () => undefined, delegated: () => false, draft: (id) => drafts.get(id) ?? { words: '', reason: '', rejecting: false }, edit: (id, _question, draft) => { drafts.set(id, draft); }, give, guide: () => undefined };
  };

  it.each([true, false])('opens the question under its own row, and sends approve or a rejection with its reason (rows: %s)', (rows) => {
    const give = vi.fn();
    render(<Plan rows={rows} tasks={[asked('a', 1), asked('b', 2)]} answers={keep(give)} />);
    expect(screen.queryByText('May b?')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Answer b' }));
    expect(screen.queryByText('May a?')).toBeNull();
    const form = within(screen.getByRole('group', { name: 'Question on b' }));
    expect(form.getByText('May b?')).toBeTruthy();
    fireEvent.click(form.getByRole('button', { name: /Approve/ }));
    expect(give).toHaveBeenLastCalledWith('b', { question: 'May b?', answer: 'approve', words: undefined, raiseTokens: undefined });
    fireEvent.click(form.getByRole('button', { name: 'Reject' }));
    expect(form.queryByText(/HITL/)).toBeNull();
  });

  it('has the question in the open card too, and in a subtask\'s row', () => {
    render(<Plan tasks={[asked('a', 1), task('p', 2, { status: 'completed', subtasks: [asked('s', 1)] })]} answers={keep()} />);
    fireEvent.click(screen.getByRole('button', { name: /^#1 a/ }));
    expect(screen.getByText('May a?')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Answer a' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Answer s' }));
    expect(screen.getByText('May s?')).toBeTruthy();
  });

  it('opens the chat to answer what is asked there, and has one Open for every other row', () => {
    const onOpenLog = vi.fn();
    render(<Plan tasks={[task('input', 1, { status: 'awaiting_user', awaitingReason: 'input', attempted: true }), task('works', 2, { status: 'in_progress', attempted: true }), sub('sub-works', 3, { attempted: true })]} answers={keep()} onOpenLog={onOpenLog} />);
    fireEvent.click(screen.getByRole('button', { name: 'Answer input' }));
    expect(onOpenLog).toHaveBeenCalledWith('input');
    const buttons = (id: string) => [...document.querySelectorAll(`[data-task-id="${id}"] .task-row-action`)].map(({ textContent }) => textContent);
    expect([buttons('input'), buttons('works'), buttons('sub-works')]).toEqual([['Answer'], ['Open'], ['Open']]);
  });
});

describe('the plans under a subplanner', () => {
  it('draws the ones that ask whatever the page, and each once', () => {
    const under = Array.from({ length: 45 }, (_, i) => entry(`n${i + 1}`, { parent: 'sub-asks', depth: 2, ...(i === 39 ? { leftToPerson: ['q'] } : {}) }));
    render(<Plan tasks={[sub('sub-asks', 1)]} tree={[entry('sub-asks'), ...under]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Subplanners of sub-asks, 45' }));
    const lines = within(screen.getByRole('list', { name: 'Subplanners of sub-asks' })).getAllByRole('button', { name: /^Open subplanner/ }).map((one) => one.getAttribute('aria-label')!);
    expect(lines).toHaveLength(31);
    expect(lines[0]).toMatch(/^Open subplanner n40/);
  });

  it('shows and counts those of every level under Subplanners', () => {
    const tree = [entry('sub-works'), entry('two', { parent: 'sub-works', depth: 2 }), entry('three', { parent: 'two', depth: 3 })];
    render(<Plan filter="subplanners" tasks={[sub('sub-works', 1), task('a', 2)]} tree={tree} />);
    expect(screen.getAllByRole('button', { name: /^Open subplanner (two|three)/ })).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Subplanners of two, 1' }));
    expect(screen.getAllByRole('button', { name: /^Open subplanner (two|three)/ })).toHaveLength(1);
  });
});
