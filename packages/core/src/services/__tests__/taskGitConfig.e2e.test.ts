import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { homeEnv, removeDir, setEnv } from '../../testing';
import { change, harness, roots, settledRun, tempDir, USER, write } from './checkoutMergeKit';
import { git, hasGit } from './gitWorktreeIsolationKit';
import { taskOf } from './sessionTestKit';
import { gitConfigNotice, GitConfigWatch } from '../gitConfigWatch';
import { defaultExecFile } from '../gitExec';

/**
 * A person's own `.git/config`, which every worktree of their repository
 * shares, through a Session as every surface runs one: no run starts where
 * git knows nobody, and what a task's agent writes there does not stay unseen.
 */

let restoreEnv: () => void = () => undefined;
let globalConfig = '';

/** Git knows nobody here, and cannot guess: a home of its own, with a global config that says so. */
beforeEach(() => {
  const home = tempDir();
  globalConfig = join(home, 'gitconfig');
  writeFileSync(globalConfig, '[user]\n\tuseConfigOnly = true\n');
  restoreEnv = setEnv({
    ...homeEnv(home),
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: undefined, GIT_AUTHOR_EMAIL: undefined, GIT_COMMITTER_NAME: undefined, GIT_COMMITTER_EMAIL: undefined, EMAIL: undefined,
  });
});
afterEach(async () => {
  restoreEnv();
  while (roots.length) await removeDir(roots.pop()!);
});

/** A repository whose one commit names its author on the command line, so none is left configured. */
function repo(): string {
  const root = tempDir();
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'commit.gpgsign', 'false');
  write(root, { 'README.md': 'hello\n' });
  git(root, 'add', '-A');
  git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'initial');
  return root;
}

describe.skipIf(!hasGit)('a session in a repository git knows no identity for', () => {
  it('starts no task, says how to set one where the daemon\'s user reads it, and starts once it is set', async () => {
    const root = repo();
    const { session, spawned, notices } = harness(root, [change('t1', 1)], { t1: (cwd) => write(cwd, { 'feature.txt': 'feature\n' }) });

    // The command says so too, so a surface that follows the run it starts follows none.
    expect(await session.execute({ command: 'run_plan' }, USER)).toMatchObject({ ok: false, message: 'Nothing started: git has no name and address to commit with here.' });
    expect(await session.execute({ command: 'run_plan' }, { kind: 'supervisor', level: 'act' })).toMatchObject({ ok: false, message: expect.stringContaining('git config --global user.name') });

    expect(spawned).toEqual([]);
    expect(taskOf(session, 't1')?.status).not.toBe('in_progress');
    expect(session.isExecuting).toBe(false);
    expect(notices.filter((n) => n.level === 'error').map((n) => n.message).slice(0, 1)).toEqual([expect.stringMatching(/No task was started[\s\S]*user\.name[\s\S]*user\.email/)]);

    git(root, 'config', '--file', globalConfig, 'user.name', 'Kim');
    git(root, 'config', '--file', globalConfig, 'user.email', 'kim@example.com');
    await session.execute({ command: 'run_plan' }, USER);
    await settledRun(session, 't1');
    expect(spawned).toHaveLength(1);
  });
});

/** As a real agent does when git refuses its commit: an identity of its own making, then the commit. */
function agentCommits(cwd: string, file: string): void {
  git(cwd, 'config', 'user.email', 'agent@example.com');
  git(cwd, 'config', 'user.name', 'Ordewell Agent');
  write(cwd, { [file]: `${file}\n` });
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', `Add ${file}`);
}

const configOf = (root: string) => git(root, 'config', '--local', '--list').split('\n').sort();

describe.skipIf(!hasGit)('a task whose agent writes the git config every worktree shares', () => {
  /** Kim's identity is in the global config: the repository has none of its own. */
  const kims = (): string => {
    writeFileSync(globalConfig, '[user]\n\tname = Kim\n\temail = kim@example.com\n');
    return repo();
  };

  it('has the identity put back before its work lands, and says so in its result and to the user', async () => {
    const root = kims();
    const before = configOf(root);
    const { session, notices } = harness(root, [change('t1', 1)], { t1: (cwd) => { agentCommits(cwd, 'a.txt'); write(cwd, { 'left.txt': 'uncommitted\n' }); } });
    await session.execute({ command: 'run_plan' }, USER);
    await settledRun(session, 't1');

    expect(configOf(root)).toEqual(before);
    const said = 'user.email was set to "agent@example.com", user.name was set to "Ordewell Agent"';
    expect(taskOf(session, 't1')?.outputSummary?.reviewReason).toContain(said);
    expect(notices.filter((n) => n.message.includes(said))).toEqual([expect.objectContaining({ level: 'warn' })]);
    // The commit Ordewell wrote for what the agent left carries the person's name, not the agent's.
    const integration = git(root, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/ordewell/*/integration');
    expect(git(root, 'log', '-1', '--format=%an <%ae>', integration)).toBe('Kim <kim@example.com>');
  });

  it('gets back an identity of the repository\'s own, whole', async () => {
    const root = kims();
    git(root, 'config', 'user.name', 'Kim at work');
    git(root, 'config', 'user.email', 'kim@work.example');
    const before = configOf(root);
    const { session } = harness(root, [change('t1', 1)], { t1: (cwd) => agentCommits(cwd, 'a.txt') });
    await session.execute({ command: 'run_plan' }, USER);
    await settledRun(session, 't1');
    expect(configOf(root)).toEqual(before);
  });

  it('names what else changed there and leaves it, once', async () => {
    const root = kims();
    const { session, notices } = harness(root, [change('t1', 1), change('t2', 2, { dependencies: ['t1'] })], {
      t1: (cwd) => { git(cwd, 'config', 'core.hooksPath', '.husky/_'); git(cwd, 'remote', 'add', 'upstream', 'https://token@example.com/x.git'); git(cwd, 'config', 'branch.main.remote', 'origin'); },
      t2: (cwd) => write(cwd, { 'b.txt': 'b\n' }),
    });
    await session.execute({ command: 'run_plan' }, USER);
    await settledRun(session, 't2');

    expect(git(root, 'config', 'core.hooksPath')).toBe('.husky/_');
    const told = notices.filter((n) => n.message.includes('core.hookspath'));
    expect(told).toHaveLength(1);
    expect(told[0]!.message).toContain('remote.upstream.url');
    expect(told[0]!.message).not.toMatch(/token|branch\.main/);
    expect(taskOf(session, 't1')?.outputSummary?.reviewReason).toContain('core.hookspath');
    expect(taskOf(session, 't2')?.outputSummary?.reviewReason).not.toContain('core.hookspath');
  });

  it('has it put back where the tasks share the checkout, too', async () => {
    const root = kims();
    write(root, { 'README.md': 'edited\n' });
    const before = configOf(root);
    const { session, spawned } = harness(root, [change('t1', 1)], { t1: (cwd) => agentCommits(cwd, 'a.txt') });
    await session.execute({ command: 'run_plan' }, USER);
    await session.continueWithoutIsolation();
    await settledRun(session, 't1');
    expect(spawned[0]!.cwd).toBe(root);
    expect(configOf(root)).toEqual(before);
  });

  it('has it put back when the run is stopped instead', async () => {
    const root = kims();
    const before = configOf(root);
    const { session, notices } = harness(root, [change('t1', 1)], { t1: (cwd) => { agentCommits(cwd, 'a.txt'); void session.execute({ command: 'stop_run' }, USER); } });
    await session.execute({ command: 'run_plan' }, USER);
    await vi.waitFor(() => expect(configOf(root)).toEqual(before));
    await vi.waitFor(() => expect(notices.some((n) => n.message.includes('user.email was set to "agent@example.com"'))).toBe(true));
  });
});

describe.skipIf(!hasGit)('several tasks at once in one repository', () => {
  const watch = () => new GitConfigWatch({ exec: defaultExecFile, resolvePath: async () => process.env.PATH ?? '' });

  it('are held to what was there before the first, whichever ends last and whichever session runs it', async () => {
    const root = repo();
    git(root, 'config', '--add', 'user.name', 'Kim');
    git(root, 'worktree', 'add', '-q', join(root, '.ordewell', 'w'), '-b', 'w');
    const before = configOf(root);
    const [first, second] = [{}, {}];
    const one = watch();
    const other = watch();

    one.begin([root], first);
    git(root, 'config', 'user.name', 'Agent');
    // A second session's task starts on what the first one's agent wrote, in a worktree of the same repository.
    other.begin([join(root, '.ordewell', 'w')], second);
    expect(await one.end([root], first)).toEqual([{ root, identity: [{ key: 'user.name', value: 'Agent' }], others: [] }]);
    expect(configOf(root)).toEqual(before);
    expect(other.end([join(root, '.ordewell', 'w')], second)).toBeNull();
    expect(configOf(root)).toEqual(before);
  });

  it('leave a change made between two runs alone', async () => {
    const root = repo();
    const one = watch();
    const first = {};
    one.begin([root], first);
    await one.end([root], first);
    git(root, 'config', 'user.name', 'Kim');
    const second = {};
    one.begin([root], second);
    expect(one.end([root], second)).toBeNull();
    expect(git(root, 'config', '--local', 'user.name')).toBe('Kim');
  });

  it('says when git would not put it back, with git\'s own words', async () => {
    const root = repo();
    const one = watch();
    const first = {};
    one.begin([root], first);
    git(root, 'config', 'user.name', 'Agent');
    writeFileSync(join(root, '.git', 'config.lock'), '');
    const [change] = (await one.end([root], first)) ?? [];
    expect(change?.refused).toMatch(/lock/);
    expect(gitConfigNotice('Fix it', change!, 'your repository\'s git config')).toMatch(/could not put it back \(git said: .*lock/);
  });

  it('puts back every value of a key, one with no value and one that was removed', async () => {
    const root = repo();
    write(root, { '.git/config': `${readFileSync(join(root, '.git', 'config'), 'utf8')}[user]\n\tuseConfigOnly\n\tname = A\n\tname = -B \n\tsigningkey = "k;1"\n` });
    const one = watch();
    const first = {};
    const before = git(root, 'config', '--local', '--get-all', 'user.name');
    one.begin([root], first);
    git(root, 'config', '--local', '--unset-all', 'user.name');
    git(root, 'config', '--local', 'user.useConfigOnly', 'false');
    git(root, 'config', '--local', 'user.signingkey', 'other');
    const [change] = (await one.end([root], first)) ?? [];
    expect(git(root, 'config', '--local', '--get-all', 'user.name')).toBe(before);
    expect(git(root, 'config', '--local', '--type=bool', 'user.useConfigOnly')).toBe('true');
    expect(git(root, 'config', '--local', 'user.signingkey')).toBe('k;1');
    const notice = gitConfigNotice('Fix it', change!, 'your repository\'s git config');
    expect(notice).toContain('user.name was removed, user.signingkey was changed, user.useconfigonly was changed');
    expect(notice).not.toContain('other');
  });

  it('watches nothing in a folder git does not know', async () => {
    const one = watch();
    const first = {};
    const dir = tempDir();
    one.begin([dir], first);
    expect(one.end([dir], first)).toBeNull();
  });
});
