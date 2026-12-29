import { describe, expect, it } from 'vitest';
import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { ctx } from './supervisorTestKit';
import { expectNoHumanWait, hasGit, runScenario, task, type PlannerWake, type RunnerScript } from './scenarioKit';

/**
 * An ops task that changed tracked files (ADR-0020) at Act: what its brief
 * names is kept and the task passes; what it does not name goes back to what
 * it held before the attempt, and the supervisor moves that change into a
 * change task the ops task depends on. Below Act nothing of this changes.
 */

const FILES = { 'README.md': 'hello\n', 'docs/notes.md': 'old notes\n', 'src/version.ts': 'export const v = 1;\n' };

const ops = (id: string, order: number, prompt: string) => task(id, order, { ops: true, prompt, title: `Release step ${id}` });

/** The patch the supervisor was told of, read from its wake-up. */
const patchIn = (message: string) => /diff in (\S+\.patch)/.exec(message)?.[1];

/**
 * The supervisor at Act as its note asks: the change goes into a change task,
 * and the ops task is rearmed behind it. The runner's script for that task is
 * added once its id is known.
 */
function movesTheChange(script: RunnerScript, change: RunnerScript[string], heard: string[]) {
  return async ({ message, tools }: PlannerWake) => {
    heard.push(message);
    const patch = patchIn(message);
    if (!patch) return;
    const edit = await tools.editPlan!({ ops: [
      { op: 'add', handle: 'change', task: { title: 'Bump the version', prompt: `Make the change in src/version.ts that ${patch} holds.`, sliceType: 'AFK' } },
      { op: 'rearm', taskId: 't1', changes: { dependencies: ['change'] } },
    ] }, ctx);
    const [{ ref }] = (JSON.parse(edit.text) as { added: { ref: string }[] }).added;
    const read = await tools.taskQuery!({ tasks: [ref], fields: ['description'] }, ctx);
    script[(JSON.parse(read.text) as { tasks: { id: string }[] }).tasks[0].id] = change;
    return `Moved the change into its own task. ${edit.text}`;
  };
}

/** The supervisor's fallback: the change was not needed, so the ops task is retried as it is. */
function retriesIt(heard: string[]) {
  return async ({ message, tools }: PlannerWake) => {
    heard.push(message);
    if (!patchIn(message)) return;
    const retried = await tools.retryTask!({ task: 't1', from: 'fresh', message: 'Do not edit repository files.' }, ctx);
    return retried.text;
  };
}

const read = (root: string, file: string) => readFileSync(join(root, file), 'utf8');

describe.skipIf(!hasGit)('an ops task that changed tracked files, at Act', () => {
  it('keeps an edit its brief names, and passes with nobody asked', async () => {
    const result = await runScenario({
      workspace: 'git',
      files: FILES,
      supervisorLevel: 'act',
      autonomy: 'full',
      autorun: true,
      plan: [ops('t1', 1, 'Write the release notes into docs/notes.md, then tag v1.')],
      runnerScript: { t1: [{ do: 'write', file: 'docs/notes.md', content: 'v1 notes\n' }, { do: 'complete' }] },
    });

    expectNoHumanWait(result);
    expect(result.tasks.map((t) => t.status)).toEqual(['completed']);
    expect(readFileSync(join(result.workspace, 'docs/notes.md'), 'utf8')).toBe('v1 notes\n');
  });

  it('puts back an edit its brief does not name, keeps its diff, and the supervisor moves it into a change task', async () => {
    const heard: string[] = [];
    const script: RunnerScript = {
      // Its second attempt, rearmed behind the change, edits nothing.
      t1: [{ do: 'write', file: 'src/version.ts', content: 'export const v = 2;\n' }, { do: 'complete' }, { do: 'complete' }],
    };
    const result = await runScenario({
      workspace: 'git',
      files: FILES,
      supervisorLevel: 'act',
      autonomy: 'full',
      autorun: true,
      settings: { mergeAtGatesAutomatically: true },
      plan: [ops('t1', 1, 'Tag v1 and push the tag.')],
      runnerScript: script,
      supervisor: movesTheChange(script, [{ do: 'write', file: 'src/version.ts', content: 'export const v = 2;\n' }, { do: 'complete' }], heard),
    });

    const told = heard.find((m) => patchIn(m));
    expect(told, heard.join('\n---\n')).toContain('src/version.ts');
    // Kept before the revert: what it holds is the attempt's change, which the revert took out of the checkout.
    expect(patchIn(told!)).toBe('.ordewell/reverted/t1-1.patch');
    const patch = read(result.workspace, patchIn(told!)!);
    expect(patch).toContain('+export const v = 2;');
    expect(patch).toContain('-export const v = 1;');
    expectNoHumanWait(result);
    const byTitle = new Map(result.tasks.map((t) => [t.title, t]));
    expect(result.tasks.map((t) => [t.title, t.status]).sort()).toEqual([['Bump the version', 'completed'], ['Release step t1', 'completed']]);
    expect(byTitle.get('Release step t1')?.dependencies).toEqual([byTitle.get('Bump the version')?.id]);
    // The change came back through its own task, landed and merged.
    expect(readFileSync(join(result.workspace, 'src/version.ts'), 'utf8')).toBe('export const v = 2;\n');
  });

  it('never touches a file the user changed before the attempt, and puts one it changed further back to the user\'s content', async () => {
    const heard: string[] = [];
    const result = await runScenario({
      workspace: 'git',
      files: FILES,
      dirtyFiles: { 'README.md': 'the user\'s own edit\n', 'src/version.ts': 'export const v = 1; // user\n' },
      supervisorLevel: 'act',
      autonomy: 'full',
      autorun: true,
      plan: [ops('t1', 1, 'Tag v1.')],
      runnerScript: { t1: [{ do: 'write', file: 'src/version.ts', content: 'export const v = 2;\n' }, { do: 'complete' }, { do: 'complete' }] },
      supervisor: retriesIt(heard),
    });

    expectNoHumanWait(result);
    expect(result.tasks.map((t) => t.status)).toEqual(['completed']);
    expect(read(result.workspace, 'README.md')).toBe('the user\'s own edit\n');
    expect(read(result.workspace, 'src/version.ts')).toBe('export const v = 1; // user\n');
    const patch = read(result.workspace, patchIn(heard.find((m) => patchIn(m))!)!);
    expect(patch).toContain('-export const v = 1; // user');
    expect(patch).not.toContain('README.md');
  });

  it('keeps the named edit and puts back the unrequested one of the same attempt', async () => {
    const heard: string[] = [];
    const result = await runScenario({
      workspace: 'git',
      files: FILES,
      supervisorLevel: 'act',
      autonomy: 'guarded',
      autorun: true,
      plan: [ops('t1', 1, 'Write the release notes into docs/notes.md, then tag v1.')],
      runnerScript: { t1: [
        { do: 'write', file: 'docs/notes.md', content: 'v1 notes\n' },
        { do: 'write', file: 'src/version.ts', content: 'export const v = 2;\n' },
        { do: 'complete' },
        { do: 'complete' },
      ] },
      supervisor: retriesIt(heard),
    });

    expectNoHumanWait(result);
    expect(result.tasks.map((t) => t.status)).toEqual(['completed']);
    expect(read(result.workspace, 'docs/notes.md')).toBe('v1 notes\n');
    expect(read(result.workspace, 'src/version.ts')).toBe('export const v = 1;\n');
    const told = heard.find((m) => patchIn(m))!;
    expect(told).toContain('src/version.ts');
    expect(told).not.toContain('docs/notes.md');
    const patch = read(result.workspace, patchIn(told)!);
    expect(patch).toContain('src/version.ts');
    expect(patch).not.toContain('docs/notes.md');
    expect(result.notices.map((n) => n.message).join('\n')).toMatch(/docs\/notes\.md\. They are kept in your checkout/);
  });

  it('neither holds on nor reverts a write another process made in a repo the attempt never reached', async () => {
    const result = await runScenario({
      workspace: 'non-git',
      files: {},
      repos: { app: { 'CHANGELOG.md': 'old\n' }, other: { 'data.txt': 'before\n' } },
      supervisorLevel: 'act',
      autonomy: 'full',
      autorun: true,
      plan: [ops('t1', 1, 'Add the v1 entry to app/CHANGELOG.md, then tag v1.')],
      runnerScript: { t1: [
        { do: 'write', file: 'app/CHANGELOG.md', content: 'v1\n' },
        // Not the runner's: nothing it ran or was told names that repo.
        { do: 'user', act: (ws) => writeFileSync(join(ws, 'other', 'data.txt'), 'written elsewhere\n') },
        { do: 'complete' },
      ] },
    });

    expectNoHumanWait(result, { strict: true });
    expect(result.tasks.map((t) => t.status)).toEqual(['completed']);
    expect(read(result.workspace, 'other/data.txt')).toBe('written elsewhere\n');
    expect(read(result.workspace, 'app/CHANGELOG.md')).toBe('v1\n');
    expect(result.notices.map((n) => n.message).join('\n')).toMatch(/not shown to have touched: other\/data\.txt/);
  });
});

describe.skipIf(!hasGit)('an edit the person makes in the checkout while an ops task runs, at Act', () => {
  it('is never put back, nor handed to the supervisor to move into a task', async () => {
    const heard: string[] = [];
    const result = await runScenario({
      workspace: 'git',
      files: { 'README.md': 'hello\n', 'notes/user.md': 'user v1\n' },
      supervisorLevel: 'act',
      autonomy: 'full',
      autorun: true,
      plan: [ops('t1', 1, 'Tag v1 and push the tag.')],
      runnerScript: { t1: [
        { do: 'user', act: (ws) => writeFileSync(join(ws, 'notes', 'user.md'), 'user v2, typed while the ops task ran\n') },
        { do: 'complete' },
        { do: 'complete' },
      ] },
      supervisor: async ({ message }) => { heard.push(message); },
      horizonMs: 30 * 60_000,
    });

    expectNoHumanWait(result);
    expect(result.tasks.map((t) => t.status)).toEqual(['completed']);
    expect(read(result.workspace, 'notes/user.md')).toBe('user v2, typed while the ops task ran\n');
    expect(heard.filter((m) => patchIn(m))).toEqual([]);
    expect(result.notices.map((n) => n.message).join('\n')).toMatch(/not shown to have touched: notes\/user\.md/);
  });

  it('is never put back for a file the ops task only read', async () => {
    const mine = '{"version":"1.0.0","scripts":{"mine":"x"}}\n';
    const result = await runScenario({
      workspace: 'git',
      files: { 'README.md': 'hello\n', 'package.json': '{"version":"1.0.0"}\n' },
      supervisorLevel: 'act',
      autonomy: 'full',
      autorun: true,
      plan: [ops('t1', 1, 'Tag v1 and push the tag.')],
      runnerScript: { t1: [
        { do: 'permission', command: 'cat package.json' },
        { do: 'user', act: (ws) => writeFileSync(join(ws, 'package.json'), mine) },
        { do: 'complete' },
        { do: 'complete' },
      ] },
      horizonMs: 30 * 60_000,
    });

    expectNoHumanWait(result);
    expect(result.tasks.map((t) => t.status)).toEqual(['completed']);
    expect(read(result.workspace, 'package.json')).toBe(mine);
    expect(result.notices.map((n) => n.message).join('\n')).toMatch(/not shown to have touched: package\.json/);
  });
});

describe.skipIf(!hasGit)('the person\'s answer to a put-back change', () => {
  it('adds the change task, carrying the kept diff, and puts the ops task back in the run behind it', async () => {
    const result = await runScenario({
      workspace: 'git',
      files: FILES,
      supervisorLevel: 'act',
      autonomy: 'full',
      autorun: true,
      plan: [ops('t1', 1, 'Tag v1.')],
      runnerScript: { t1: [{ do: 'write', file: 'src/version.ts', content: 'export const v = 2;\n' }, { do: 'complete' }] },
      horizonMs: 30 * 60_000,
    });
    const [wait] = result.session.escalations();
    expect(wait).toMatchObject({ kind: 'files-changed', task: { id: 't1' } });
    expect(wait.options.map((o) => o.id)).toContain('move-change');

    const answered = await result.session.answerEscalation(wait.id, 'move-change');

    expect(answered).toMatchObject({ ok: true });
    const change = result.session.planTasks.find((t) => t.id !== 't1');
    expect(change).toMatchObject({ title: 'Change for Release step t1', type: 'ai' });
    expect(change?.prompt).toContain(join(result.workspace, '.ordewell', 'reverted', 't1-1.patch'));
    expect(change?.ops).toBeUndefined();
    const opsTask = result.session.planTasks.find((t) => t.id === 't1');
    expect(opsTask?.dependencies).toEqual([change?.id]);
    expect(opsTask?.status).not.toBe('awaiting_user');
    expect(opsTask?.opsReverted).toBeUndefined();
  });
});

describe('an ops task in a folder that is no repository', () => {
  it('changes files with no hold, since no tree check runs there', async () => {
    const result = await runScenario({
      workspace: 'non-git',
      files: FILES,
      supervisorLevel: 'act',
      autonomy: 'full',
      autorun: true,
      plan: [ops('t1', 1, 'Tag v1.')],
      runnerScript: { t1: [{ do: 'write', file: 'src/version.ts', content: 'export const v = 2;\n' }, { do: 'complete' }] },
    });

    expectNoHumanWait(result, { strict: true });
    expect(result.tasks.map((t) => t.status)).toEqual(['completed']);
    expect(read(result.workspace, 'src/version.ts')).toBe('export const v = 2;\n');
  });
});

describe.skipIf(!hasGit).each(['watch', 'off'] as const)('below Act, at %s', (supervisorLevel) => {
  it('still waits on the user with the files left in the checkout, even a named one', async () => {
    const result = await runScenario({
      workspace: 'git',
      files: FILES,
      supervisorLevel,
      autonomy: 'full',
      autorun: true,
      plan: [ops('t1', 1, 'Write the release notes into docs/notes.md.')],
      runnerScript: { t1: [{ do: 'write', file: 'docs/notes.md', content: 'v1 notes\n' }, { do: 'write', file: 'src/version.ts', content: 'export const v = 2;\n' }, { do: 'complete' }] },
      horizonMs: 60 * 60_000,
    });

    expect(result.openWaits).toEqual([expect.objectContaining({ source: 'files-changed', taskId: 't1' })]);
    expect(result.tasks[0]).toMatchObject({ status: 'awaiting_user', awaitingReason: 'files-changed' });
    expect(result.tasks[0].opsReverted).toBeUndefined();
    expect(read(result.workspace, 'docs/notes.md')).toBe('v1 notes\n');
    expect(read(result.workspace, 'src/version.ts')).toBe('export const v = 2;\n');
  });
});
