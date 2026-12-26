import { describe, it, expect, beforeAll, vi } from 'vitest';
import { onRow } from './onRow';
import { initialState, reduce, type Step } from '../reducer';
import { planLayout } from '../layout';
import { style } from '../ansi';
import { runEffect, type EffectDeps, type OrdewellApi } from '../effects';
import type { ModeView, TaskView, TuiState } from '../state';

beforeAll(() => { style.enabled = false; });

const task = (over: Partial<TaskView> = {}): TaskView => ({
  id: 't1', order: 1, title: 'Fix the parser', type: 'ai', status: 'pending', dependencies: [], assignedRunner: 'claude-code', ...over,
});
const deploy = (over: Partial<TaskView> = {}): TaskView =>
  task({ id: 'o2', order: 2, title: 'Redeploy on dev', ops: true, dependencies: ['t1'], ...over });

const state = (tasks: TaskView[], over: Partial<TuiState> = {}): TuiState =>
  initialState({ sessionId: 's1', rows: 60, cols: 220, focus: 'chat', tasks, ...over });
// The plan pane alone, wide enough that nothing it says is wrapped or cut.
const frame = (tasks: TaskView[], over: Partial<TuiState> = {}): string => planLayout(state(tasks, over), 60, 200).lines.join('\n');
const press = (s: TuiState, char: string): Step => reduce(s, { type: 'key', key: { name: 'char', char } });

const isolated = { branch: 'ordewell/t1', worktree: '/wt/t1', repos: ['.'] };

/** The same with one task open, which says everything there is to say of it. */
const openFrame = (tasks: TaskView[], id = tasks[0]!.id): string => frame(tasks, { expandedTaskId: id });

describe('a plan row, pinned before its rules move to core', () => {
  it.each([
    ['blocked', '!'],
    ['pending', '·'],
    ['approved', '·'],
  ])('%s draws %s before anything has started', (status, icon) => {
    expect(frame([task({ status })])).toContain(`  ${icon}  1  AI Fix the parser`);
  });

  it.each([
    ['completed', 'DONE 1', '✓'],
    ['failed', 'NEEDS YOU 1', '✗'],
    ['awaiting_user', 'NEEDS YOU 1', '◆'],
    ['in_progress', 'RUNNING 1', '⠋'],
  ])('%s stands under its heading, %s, with %s', (status, heading, icon) => {
    const lines = frame([task({ status })]).split('\n');
    const at = lines.findIndex((line) => line.includes(heading));
    expect(at).toBeGreaterThan(0);
    expect(lines[at + 1]).toMatch(new RegExp(`^  ${icon}   #1 Fix the parser`));
  });

  it('draws a quiet running task with ~', () => {
    expect(frame([task({ status: 'in_progress', idleSince: '2026-01-01T00:00:00Z' })])).toContain('  ~   #1 Fix the parser');
  });

  it('says how long a quiet task has said nothing, as every surface does', () => {
    const out = frame([task({ status: 'in_progress', idleSince: '2026-01-01T00:00:00Z' })], { now: Date.parse('2026-01-01T00:12:30Z') });
    expect(out).toMatch(/#1 Fix the parser +quiet for 12 min/);
  });

  it('leaves a running task to its spinner, naming the runner first', () => {
    const out = frame([task({ status: 'in_progress' })]);
    expect(out).not.toContain('working');
    expect(out).toMatch(/#1 Fix the parser +claude-code/);
  });

  it.each(['completed', 'failed'] as const)('says no activity word on a %s row', (status) => {
    const out = openFrame([task({ status })]);
    expect(out).not.toContain('working');
    expect(out).not.toContain('quiet');
    expect(out).toMatch(/^\s+claude-code · default model$/m);
  });

  it('keeps the word that opens an approval and the one that names an awaiting task', () => {
    expect(openFrame([task({ status: 'in_progress', awaitingApproval: 1 })]))
      .toMatch(/^\s+waiting for approval: enter opens it · claude-code · default model$/m);
    expect(openFrame([task({ status: 'awaiting_user', awaitingReason: 'input' })]))
      .toMatch(/^\s+waiting for your input · claude-code · default model$/m);
  });

  it('names a manual and an ops task by kind', () => {
    expect(frame([task({ type: 'user' })])).toContain('  ·  1 MAN Fix the parser');
    expect(frame([deploy()])).toContain('  ·  2 OPS Redeploy on dev');
  });

  it.each([
    ['input', 'waiting for your input'],
    ['checkpoint', 'checkpoint'],
    ['conflict', 'merge conflict'],
    ['files-changed', 'changed tracked files'],
  ] as const)('an awaiting task waiting on %s reads "%s"', (awaitingReason, label) => {
    const waiting = task({ status: 'awaiting_user', awaitingReason });
    expect(frame([waiting])).toMatch(new RegExp(`#1 Fix the parser +${label}`));
    expect(openFrame([waiting])).toContain(`    ${label} · claude-code`);
  });

  it('counts approvals beyond one, and puts them ahead of the status', () => {
    expect(openFrame([task({ status: 'in_progress', awaitingApproval: 1 })])).toContain('waiting for approval: enter opens it · claude-code');
    expect(openFrame([task({ status: 'in_progress', awaitingApproval: 3 })])).toContain('waiting for approval (3): enter opens it · claude-code');
  });

  it('marks a conflict, naming the repo and files but not a lone root repo', () => {
    const conflict = (conflictRepo: string) => task({ status: 'awaiting_user', isolation: { ...isolated, state: 'conflict', conflictRepo, conflictFiles: ['a.ts', 'b.ts'] } });
    expect(frame([conflict('api')])).toContain('⚠ merge conflict in api (a.ts, b.ts): its work is kept on its own branch');
    expect(frame([conflict('.')])).toContain('⚠ merge conflict (a.ts, b.ts): its work is kept on its own branch');
  });

  it('marks a repair in flight, with its attempt once the stream has one', () => {
    const repairing = (repair?: { attempt: number; limit: number }) =>
      task({ status: 'in_progress', isolation: { ...isolated, state: 'repairing', conflictFiles: ['a.ts'], repair } });
    expect(openFrame([repairing({ attempt: 1, limit: 3 })])).toContain('↻ repairing conflict in a.ts (attempt 1/3)');
    expect(openFrame([repairing()])).toMatch(/↻ repairing conflict in a\.ts\s*$/m);
  });

  it('says a task landed after a repair only once it is integrated', () => {
    const repaired = (state: 'integrated' | 'active') => task({ status: 'completed', isolation: { ...isolated, state, repairedFiles: ['a.ts'] } });
    expect(openFrame([repaired('integrated')])).toContain('↻ landed after repairing conflict in a.ts');
    expect(openFrame([repaired('active')])).not.toContain('landed after repairing');
  });

  it('names what a merge gate waits on, by order, and an unknown id as is', () => {
    expect(openFrame([task({ status: 'completed' }), deploy({ mergeGate: ['t1', 'ghost'] })], 'o2'))
      .toContain('⏸ waits for Merge all: #1, ghost not merged into your branch yet');
  });

  it('says a task added after the plan was approved waits for the user, and how to approve it (ADR-0035)', () => {
    expect(frame([task({ waitsForApproval: true })])).toContain('⏸ waits for your approval · f approves it · /run approves all');
    expect(frame([task({ waitsForApproval: true, status: 'in_progress' })])).not.toContain('waits for your approval');
  });

  it('wraps a row\'s status line in a narrow pane rather than cutting it off, under its glyph', () => {
    const narrow = planLayout(state([task({ waitsForApproval: true })]), 60, 40).lines;
    const at = narrow.findIndex((line) => line.includes('⏸'));
    expect(narrow.slice(at, at + 2)).toEqual([
      '    ⏸ waits for your approval · f',
      '       approves it · /run approves all',
    ]);
  });

  it('draws a failed task its replacement redoes as being redone by it, while that is still to pass (the replaces link)', () => {
    const redo = (status: string) => task({ id: 't2', order: 2, title: 'Fix the parser again', status, replaces: ['t1'] });
    expect(openFrame([task({ status: 'failed' }), redo('in_progress')])).toContain('↷ being redone by #2: it closes as replaced once that passes');
    expect(frame([task({ status: 'failed' }), redo('failed')])).not.toContain('being redone');
  });

  it('draws a task a failure blocks as blocked by the failed task, through its dependencies (ADR-0034)', () => {
    const tasks = [
      task({ status: 'failed' }),
      task({ id: 't2', order: 2, title: 'Wire the parser', dependencies: ['t1'] }),
      task({ id: 't3', order: 3, title: 'Test the parser', status: 'approved', dependencies: ['t2'] }),
    ];
    expect(frame(tasks)).toMatch(/○ +#2 Wire the parser +blocked by #1/);
    for (const id of ['t2', 't3']) expect(openFrame(tasks, id)).toContain('⊘ blocked by #1: runs once it is retried and passes');
  });

  it('draws a skipped task apart from a done one, with why, and lets what depends on it go ahead', () => {
    const tasks = [
      task({ status: 'skipped', skipReason: 'the host has no GPU' }),
      task({ id: 't2', order: 2, title: 'Wire the parser', dependencies: ['t1'] }),
    ];
    const out = frame(tasks, { expandedTaskId: 't1', doneOpen: true });
    expect(out).toMatch(/» +#1 Fix the parser/);
    expect(out).toContain('» skipped: the host has no GPU: nothing of it landed; m done lands its kept work');
    expect(out).toMatch(/○ +#2 Wire the parser$/m);
    expect(out).not.toContain('blocked by');
  });

  it('warns about an ops task that changed tracked files', () => {
    expect(frame([deploy({ status: 'awaiting_user', awaitingReason: 'files-changed' })]))
      .toContain('⚠ an ops task changed tracked files: check them, then m done or /retry');
  });

  it('shows the expanded detail: status, ops, forced start, autonomy and dependencies', () => {
    const modes: Record<string, ModeView[]> = { 'claude-code': [{ id: 'yolo', label: 'Yolo', autonomous: true }] };
    const out = frame(
      [task({ status: 'completed' }), deploy({ status: 'awaiting_user', taskMode: 'yolo', forcedPastGate: ['Fix the parser'], dependencies: ['t1', 'ghost'] })],
      { expandedTaskId: 'o2', modesByRunner: modes },
    );
    expect(out).toContain('    Needs you');
    expect(out).toContain('Runs in your checkout, not a worktree, once the work it depends on is merged. O makes it a change task.');
    expect(out).toContain('Started before the work of Fix the parser was merged into your branch.');
    expect(out).toContain('Runs without permission prompts (Full). Change the level with /settings.');
    expect(out).toMatch(/Depends on\n.*#1, ghost/);
  });
});

describe('task texts and actions, pinned before their rules move to core', () => {
  it.each([
    [[] as TaskView[], 'This cannot be undone.'],
    [[deploy()], '1 task depends on it and will lose that dependency: #2 Redeploy on dev.'],
    [[deploy(), task({ id: 'x3', order: 3, title: 'Tag it', dependencies: ['t1'] })], '2 tasks depend on it and will lose that dependency: #2 Redeploy on dev, #3 Tag it.'],
  ])('confirms a removal, naming the dependents', (others, message) => {
    const asked = press(state([task(), ...others], { focus: 'plan' }), 'd').state;
    expect(asked.overlay).toMatchObject({ kind: 'confirm', title: 'Remove #1 Fix the parser?', message });
  });

  it('confirms a force start past the merge gate, naming the unmerged work', () => {
    const asked = press(onRow(state([task({ status: 'completed' }), deploy({ mergeGate: ['t1', 'ghost'] })], { focus: 'plan' }), 'o2'), 'f').state;
    expect(asked.overlay).toMatchObject({
      kind: 'confirm',
      title: 'Force start #2 Redeploy on dev?',
      message: 'It waits for Merge all: the work of #1 Fix the parser, ghost is not merged into your branch yet, so it would act without it. Starting it now is kept on the task.',
    });
  });

  it('asks the same from /force-start', () => {
    const s = state([task({ status: 'completed' }), deploy({ mergeGate: ['t1'] })], { focus: 'chat' });
    const asked = reduce({ ...s, editor: { ...s.editor, text: '/force-start 2', cursor: 14 } }, { type: 'key', key: { name: 'enter' } }).state;
    expect(asked.overlay).toMatchObject({ kind: 'confirm', title: 'Force start #2 Redeploy on dev?' });
  });

  it.each([
    ['completed', 'uncomplete'],
    ['pending', 'complete'],
    ['awaiting_user', 'complete'],
    ['failed', 'complete'],
  ])('m on a %s task asks to %s it, and sends nothing yet', (status, direction) => {
    const asked = press(onRow(state([task({ status })], { focus: 'plan' }), 't1'), 'm');
    expect(asked.effects).toEqual([]);
    expect(asked.state.overlay).toMatchObject({ kind: 'confirm', action: { kind: 'mark-override', direction, seen: status } });
  });

  it('adds a task with its title as description and prompt', async () => {
    const addTask = vi.fn().mockResolvedValue({ ok: true });
    const deps: EffectDeps = {
      api: { addTask } as unknown as OrdewellApi,
      workspace: '/ws', port: 3742, dispatch: () => {}, newSessionId: () => 's2', setEnvVar: () => {}, saveAutonomy: () => ({ overridden: false }), hasBin: () => true,
      login: async () => ({ kind: 'exited' as const, code: 0 }),
      exit: vi.fn(),
      reviveDaemon: vi.fn(), setMouseCapture: vi.fn(), writeTerminal: vi.fn(),
    };
    // Only the request is pinned; the plan refresh after it has no daemon to reach.
    await runEffect({ type: 'addTask', sessionId: 's1', title: 'Docs' }, deps).catch(() => undefined);
    expect(addTask).toHaveBeenCalledWith('s1', { title: 'Docs', description: 'Docs', prompt: 'Docs', type: 'ai' });
  });
});
