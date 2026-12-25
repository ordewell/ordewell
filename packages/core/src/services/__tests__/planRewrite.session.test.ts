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

describe('what a rewrite says that the plan does not take', () => {
  const taken = 'Read as a task that is kept as it stands, so nothing written of it was taken: ';

  it.each([
    ['its own title over other work', spec('task-1', 'Run tests', { prompt: 'run the logout suite' }), '"Run tests" is "Run tests" (completed)'],
    ['another title over a prompt all tasks share', spec('task-1', 'Add logout', { prompt: 'do Run tests' }), '"Add logout" is "Run tests" (completed)'],
  ])('is named for a finished task: %s', async (_what, written, named) => {
    const { submit } = await rewriting([ran('task-1', 1, 'Run tests'), ran('task-2', 2, 'Ship')]);
    expect((await submit(written, spec('task-2', 'Ship'))).warnings).toEqual([`${taken}${named}. If one is other work, add it as a task of its own.`]);
  });

  it('is named for an open part of a finished task', async () => {
    const { submit } = await rewriting([ran('task-1', 1, 'Add login', { subtasks: [task('s1', 1, { title: 'Write tests' })] })]);
    const { warnings } = await submit(spec('task-1', 'Add login', { subtasks: [spec('s1', 'Add logout')] }));
    expect(warnings).toEqual([expect.stringMatching(/^Read as a task that is kept.*"Add logout" is "Write tests" \((pending|approved)\)/)]);
  });

  it('is not where a finished task was written as part of another: it stays where it was', async () => {
    const { submit, rows } = await rewriting([ran('a', 1, 'Build'), ran('b', 2, 'Test')]);
    expect((await submit(spec('a', 'Build', { subtasks: [spec('b', 'Test')] }))).warnings).toEqual([]);
    expect(rows()).toEqual(['#1 a Build: completed', '#2 b Test: completed']);
  });

  it('is not where a finished task is restated under a new one: it does not run again', async () => {
    const { submit, find } = await rewriting([ran('task-1', 1, 'Add login'), ran('b', 2, 'Write tests'), ran('c', 3, 'Ship')]);
    await submit(spec('task-1', 'Add logout', { subtasks: [spec('b', 'Write tests')] }), spec('c', 'Ship'));
    expect(find('task-1--2').subtasks.map((t) => [t.id, t.status])).toEqual([['b', 'completed']]);
  });

  it('knows a finished task written again with an id that had been given again', async () => {
    const { submit, rows } = await rewriting([ran('task-1', 1, 'Add login'), ran('task-1--2', 2, 'Add logout'), ran('task-1--3', 3, 'Add profile')]);
    await submit(spec('task-1', 'Add login'), spec('task-1--2', 'Add profile'));
    expect(rows()).toEqual(['#1 task-1 Add login: completed', '#2 task-1--2 Add logout: completed', '#3 task-1--3 Add profile: completed']);
  });

  it('lets a task redo the one whose id it was written with', async () => {
    const { submit, find } = await rewriting([ran('task-1', 1, 'Deploy', { status: 'awaiting_user' }), ran('c', 2, 'Ship')]);
    expect((await submit(spec('task-1', 'Publish by hand', { replaces: ['task-1'] }), spec('c', 'Ship'))).errors).toEqual([]);
    expect(find('task-1--2').replaces).toEqual(['task-1']);
  });

  it('keeps a failed script that is written over as its own redo, and says so', async () => {
    const { submit, rows } = await rewriting([ran('task-1', 1, 'Deploy', { status: 'failed', type: 'script', commands: [['npm', 'run', 'deploy']], prompt: undefined }), ran('c', 2, 'Ship')]);
    const { errors, warnings } = await submit(spec('task-1', 'Publish by hand', { replaces: ['#1'] }), spec('c', 'Ship'));
    expect(errors).toEqual([]);
    expect(rows()).toEqual(['#1 task-1 Deploy: failed', '#2 c Ship: completed']);
    expect(warnings.join()).toContain('"Publish by hand" is "Deploy" (failed)');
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

  it('starts no body task added to a loop whose check has passed', async () => {
    const { submit, rows, find } = await rewriting([ran('check', 1, 'Check', { loop }), task('fix', 2, { title: 'Fix', status: 'skipped', dependencies: ['check'] })]);
    const { errors, warnings } = await submit(spec('check', 'Check', { loop: { body: ['mend'] } }), spec('mend', 'Mend', { dependencies: ['check'] }));
    expect(errors).toEqual([]);
    expect(rows()).toEqual(['#1 check Check: completed', '#3 mend Mend: skipped']);
    expect(find('check').loop!.body).toEqual(['mend']);
    expect(warnings.join()).toContain('"Mend"');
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
    const { warnings } = await submit(spec('check', 'Check', { loop }), spec('fix', 'Mend what it finds', { dependencies: ['check'] }));
    expect(warnings.join()).toContain('Will not run, since the task was skipped before or its loop\'s check has passed: "Mend what it finds".');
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
