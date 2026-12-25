import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Task } from '../../models/Task';
import { makeSession } from './sessionTestKit';
import { ctx, heldPlanner, plan, task, until } from './supervisorTestKit';

/** What a planner that submits a whole plan over one that ran is answered, and what the plan then holds. */
const spec = (id: string, title: string, over: Record<string, unknown> = {}) => ({ id, title, description: title, type: 'ai', prompt: `do ${title}`, dependencies: [], sliceType: 'AFK', autonomy: 'AFK', assignedRunner: 'claude-code', ...over });
const ran = (id: string, order: number, title: string, over: Partial<Task> = {}) => task(id, order, { title, prompt: `do ${title}`, status: 'completed', ...over });

async function rewriting(tasks: Task[]) {
  const planner = heldPlanner();
  const session = makeSession({ aiService: planner.aiService });
  session.loadPlan(plan(tasks, { status: 'draft' }), 'build it', process.cwd());
  void session.continueConversation('go on');
  await until(() => planner.calls.length === 1);
  return {
    submit: async (...written: unknown[]) => {
      const reply = await planner.tools().submitPlan!({ tasks: written } as never, ctx);
      const { warnings = [], errors = [] } = JSON.parse(reply.text) as { warnings?: string[]; errors?: { message: string }[] };
      return { warnings, errors: errors.map((e) => e.message) };
    },
    /** Number, id, title and whether it is over, by number. */
    rows: () => [...session.planTasks].sort((a, b) => a.order - b.order).map((t) => `#${t.order} ${t.id} ${t.title}: ${t.status === 'approved' ? 'to run' : t.status}`),
    find: (id: string) => session.planTasks.find((t) => t.id === id)! as Task,
  };
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] }); });
afterEach(() => { vi.useRealTimers(); });

describe('a new task written under a finished one\'s id', () => {
  it('lands beside it, though another task of the plan is restated, and the answer says so', async () => {
    const { submit, rows } = await rewriting([ran('task-1', 1, 'Add login'), ran('task-2', 2, 'Run tests')]);
    const { warnings } = await submit(spec('task-1', 'Add logout'), spec('task-2', 'Run tests'));
    expect(rows()).toEqual(['#1 task-1 Add login: completed', '#2 task-2 Run tests: completed', '#3 task-1--2 Add logout: to run']);
    expect(warnings.join('\n')).toContain('"task-1" is "task-1--2"');
    expect(warnings.join('\n')).toContain('"Add logout" is a new task beside "Add login" (completed)');
  });

  it('is known again by the id it was written with when the plan is written once more, reworded finished task and all', async () => {
    const { submit, rows } = await rewriting([ran('task-1', 1, 'Add login'), ran('task-2', 2, 'Run tests')]);
    await submit(spec('task-1', 'Add logout'), spec('task-2', 'Run tests'));
    const landed = ['#1 task-1 Add login: completed', '#2 task-2 Run tests: completed', '#3 task-1--2 Add logout: to run'];
    await submit(spec('task-1', 'Add logout'), spec('task-2', 'Run tests'));
    expect(rows()).toEqual(landed);
    await submit(spec('task-1', 'Add the login'), spec('task-1--2', 'Add logout'), spec('task-2', 'Run tests'));
    expect(rows()).toEqual(landed);
  });

  it.each([
    ['skipped', { status: 'skipped' }, ['#2 task-2 Run tests: completed', '#3 task-1--2 Add logout: to run']],
    ['at work', { status: 'awaiting_user' }, ['#1 task-1 Add login: awaiting_user', '#2 task-2 Run tests: completed', '#3 task-1--2 Add logout: to run']],
    ['a script that failed', { status: 'failed', type: 'script', commands: [['npm', 'run', 'login']], prompt: undefined }, ['#2 task-2 Run tests: completed', '#3 task-1--2 Add logout: to run']],
  ] as const)('is not lost under one that is %s either', async (_what, over, expected) => {
    const { submit, rows } = await rewriting([ran('task-1', 1, 'Add login', over as unknown as Partial<Task>), ran('task-2', 2, 'Run tests')]);
    await submit(spec('task-1', 'Add logout'), spec('task-2', 'Run tests'));
    expect(rows()).toEqual(expected);
  });

  it('is what the plan\'s other new tasks wait for', async () => {
    const { submit, find } = await rewriting([ran('task-1', 1, 'Add login'), ran('task-2', 2, 'Run tests')]);
    await submit(spec('task-1', 'Add logout'), spec('task-2', 'Run tests'), spec('task-3', 'Ship', { dependencies: ['task-1', 'task-2'] }));
    expect(find('task-3').dependencies).toEqual(['task-1--2', 'task-2']);
  });

  it('brings its own subtasks, though one restates a part of the finished task', async () => {
    const { submit, rows, find } = await rewriting([ran('task-1', 1, 'Add login', { subtasks: [ran('s1', 1, 'Write tests')] }), ran('task-2', 2, 'Run tests')]);
    const { errors } = await submit(spec('task-1', 'Add logout', { subtasks: [spec('s1', 'Write tests')] }), spec('task-2', 'Run tests'));
    expect(errors).toEqual([]);
    expect(rows()).toEqual(['#1 task-1 Add login: completed', '#2 task-2 Run tests: completed', '#3 task-1--2 Add logout: to run']);
    expect(find('task-1').subtasks.map((t) => t.id)).toEqual(['s1']);
    expect(find('task-1--2').subtasks.map((t) => [t.id, t.status])).toEqual([['s1--2', 'approved']]);
  });

  it('is told of where it was written as part of a finished one, which takes no more', async () => {
    const { submit, rows } = await rewriting([ran('task-1', 1, 'Add login'), task('task-2', 2, { title: 'Run tests' })]);
    const { warnings } = await submit(spec('task-1', 'Add login', { subtasks: [spec('s9', 'Add logout')] }), spec('task-2', 'Run tests'));
    expect(rows()).toEqual(['#1 task-1 Add login: completed', '#2 task-2 Run tests: to run']);
    expect(warnings).toEqual(['Not added, since the task it was written under is kept as it stands: "Add logout" under "Add login". Add it as a task of its own if it is still to do.']);
  });
});

describe('a finished task restated in other words', () => {
  const prompt = 'Add a login page with email and password. Keep a session for 30 days.';

  it.each([
    ['its title and prompt touched up', { title: 'Add the login page.', prompt: 'Add the login page with an email and a password. Keep each session for 30 days.' }],
    ['a new title over the same prompt', { title: 'Login', prompt }],
    ['its own title over a new prompt', { title: 'Add login page', prompt: 'Done already.' }],
  ])('does not run again: %s', async (_what, over) => {
    // Alone in the plan, so nothing else says that the plan does not start over.
    const { submit, rows } = await rewriting([ran('task-1', 1, 'Add login page', { prompt })]);
    await submit(spec('task-1', over.title, { prompt: over.prompt }), spec('task-2', 'Ship'));
    expect(rows()).toEqual(['#1 task-1 Add login page: completed', '#2 task-2 Ship: to run']);
  });

  it('is named in the answer where neither its title nor its prompt is the old one', async () => {
    const { submit } = await rewriting([ran('task-1', 1, 'Add login page', { prompt })]);
    const { warnings } = await submit(spec('task-1', 'Add the login page', { prompt: `${prompt} Done.` }));
    expect(warnings).toEqual(['Read as a task that is kept as it stands, so nothing written of it was taken: "Add the login page" is "Add login page" (completed). If one is other work, add it as a task of its own.']);
  });

  it.each([
    ['one more word', 'Add login page tests', 'Add login page tests with email and password. Keep a session for 30 days.'],
    ['one other word', 'Add logout page', 'Add a logout page with email and password. Keep a session for 30 days.'],
    ['the same words over other work', 'Add a login page', 'Write the help article that says how to reset a forgotten code.'],
  ])('is not what a title that may be other work names: %s keeps both and says so', async (_what, title, written) => {
    const { submit, rows } = await rewriting([ran('task-1', 1, 'Add login page', { prompt }), ran('task-2', 2, 'Run tests')]);
    const { warnings } = await submit(spec('task-1', title, { prompt: written }), spec('task-2', 'Run tests'));
    expect(rows()).toEqual(['#1 task-1 Add login page: completed', '#2 task-2 Run tests: completed', `#3 task-1--2 ${title}: to run`]);
    expect(warnings.join('\n')).toContain('If one is the same work, remove the new one.');
  });

  it('is told apart in a script written without spaces', async () => {
    const { submit, rows } = await rewriting([ran('task-1', 1, '添加登录页面'), ran('task-2', 2, 'Run tests')]);
    await submit(spec('task-1', '添加登出页面'), spec('task-2', 'Run tests'));
    expect(rows()).toHaveLength(3);
  });
});

describe('a link the planner did not write', () => {
  const loop = { body: ['fix'], maxRounds: 3 };

  it('leaves a finished check\'s loop with the body task it names, where the plan starts over', async () => {
    const { submit, rows, find } = await rewriting([ran('check', 1, 'Check', { loop }), task('fix', 2, { title: 'Fix', status: 'skipped', dependencies: ['check'] })]);
    const { errors } = await submit(spec('n1', 'Write docs'));
    expect(errors).toEqual([]);
    expect(rows()).toEqual(['#1 check Check: completed', '#3 n1 Write docs: to run']);
    expect(find('check').loop).toBeUndefined();
  });

  it('leaves a check that waits on the user with the body the plan now gives its loop', async () => {
    const { submit, find } = await rewriting([ran('check', 1, 'Check', { loop, status: 'awaiting_user' }), task('fix', 2, { title: 'Fix', dependencies: ['check'] })]);
    const { errors } = await submit(spec('check', 'Check', { loop: { body: ['mend'] } }), spec('mend', 'Mend', { dependencies: ['check'] }));
    expect(errors).toEqual([]);
    expect(find('check').loop).toEqual({ body: ['mend'], maxRounds: 3 });
  });

  it('gives a new check a body of its own, though the old loop\'s body task is restated', async () => {
    const { submit, rows, find } = await rewriting([ran('t', 1, 'Build'), ran('check', 2, 'Check login', { loop }), task('fix', 3, { title: 'Fix', status: 'skipped', dependencies: ['check'] })]);
    const { errors } = await submit(spec('t', 'Build'), spec('check', 'Check logout', { loop }), spec('fix', 'Fix', { dependencies: ['check'] }));
    expect(errors).toEqual([]);
    expect(rows()).toEqual(['#1 t Build: completed', '#2 check Check login: completed', '#4 check--2 Check logout: to run', '#5 fix--2 Fix: to run']);
    expect(find('check').loop).toBeUndefined();
    expect(find('check--2').loop!.body).toEqual(['fix--2']);
  });

  it('starts no body task of a loop that is over, however it is written', async () => {
    const { submit, rows, find } = await rewriting([ran('check', 1, 'Check', { loop }), task('fix', 2, { title: 'Fix', status: 'skipped', dependencies: ['check'] })]);
    await submit(spec('check', 'Check', { loop }), spec('fix', 'Mend what it finds', { dependencies: ['check'] }));
    expect(rows()).toEqual(['#1 check Check: completed', '#2 fix Mend what it finds: skipped']);
    expect(find('check').loop).toEqual(loop);
  });

  it('leaves a restated finished task with the old dependency it names', async () => {
    const { submit, rows, find } = await rewriting([task('a', 1, { title: 'Old one', status: 'skipped' }), ran('b', 2, 'Build', { dependencies: ['a'] })]);
    const { errors } = await submit(spec('b', 'Build'), spec('c', 'Ship', { dependencies: ['b'] }));
    expect(errors).toEqual([]);
    expect(rows()).toEqual(['#2 b Build: completed', '#3 c Ship: to run']);
    expect(find('b').dependencies).toEqual([]);
  });
});
