import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { existsSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'fs';
import { join } from 'path';
import { buildSync } from 'esbuild';
import { homeEnv, removeDir, setEnv, type FakeRunnerSession } from '../../testing';
import { agentGit, change, harness, roots, settledRun, tempDir, USER, write } from './checkoutMergeKit';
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
function agentCommits(agent: FakeRunnerSession, cwd: string, file: string): void {
  agentGit(agent, cwd, 'config', 'user.email', 'agent@example.com');
  agentGit(agent, cwd, 'config', 'user.name', 'Ordewell Agent');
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
    const { session, notices } = harness(root, [change('t1', 1)], { t1: (cwd, agent) => { agentCommits(agent, cwd, 'a.txt'); write(cwd, { 'left.txt': 'uncommitted\n' }); } });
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
    const { session } = harness(root, [change('t1', 1)], { t1: (cwd, agent) => agentCommits(agent, cwd, 'a.txt') });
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
    const { session, spawned } = harness(root, [change('t1', 1)], { t1: (cwd, agent) => agentCommits(agent, cwd, 'a.txt') });
    await session.execute({ command: 'run_plan' }, USER);
    await session.continueWithoutIsolation();
    await settledRun(session, 't1');
    expect(spawned[0]!.cwd).toBe(root);
    expect(configOf(root)).toEqual(before);
  });

  it('has it put back when the run is stopped instead', async () => {
    const root = kims();
    const before = configOf(root);
    const { session, notices } = harness(root, [change('t1', 1)], { t1: (cwd, agent) => { agentCommits(agent, cwd, 'a.txt'); void session.execute({ command: 'stop_run' }, USER); } });
    await session.execute({ command: 'run_plan' }, USER);
    await vi.waitFor(() => expect(configOf(root)).toEqual(before));
    await vi.waitFor(() => expect(notices.some((n) => n.message.includes('user.email was set to "agent@example.com"'))).toBe(true));
  });
});

describe.skipIf(!hasGit)('an identity the person sets while a task runs', () => {
  it('stays, lands with the work, and is told without being called the agent\'s', async () => {
    const root = repo();
    git(root, 'config', 'user.name', 'Kim');
    git(root, 'config', 'user.email', 'kim@home.example');
    const { session, notices } = harness(root, [change('t1', 1)], {
      t1: (cwd, agent) => {
        // A read shows nothing of who writes.
        agentGit(agent, cwd, 'config', 'user.email');
        git(root, 'config', 'user.email', 'kim@work.example');
        write(cwd, { 'a.txt': 'a\n' });
      },
    });
    await session.execute({ command: 'run_plan' }, USER);
    await settledRun(session, 't1');

    expect(git(root, 'config', '--local', 'user.email')).toBe('kim@work.example');
    const integration = git(root, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/ordewell/*/integration');
    expect(git(root, 'log', '-1', '--format=%an <%ae>', integration)).toBe('Kim <kim@work.example>');
    const told = notices.filter((n) => n.message.includes('kim@work.example')).map((n) => n.message);
    expect(told).toEqual([expect.stringContaining('user.email was set to "kim@work.example" (it was "kim@home.example"). Ordewell left it')]);
  });
});

describe.skipIf(!hasGit)('the config watch', () => {
  const watch = () => new GitConfigWatch({ exec: defaultExecFile, resolvePath: async () => process.env.PATH ?? '' });
  /** A command of an agent's, as its runner tells of it, run. */
  const runs = (one: GitConfigWatch, holder: object, cwd: string, ...args: string[]) => {
    one.noteCall(holder, { command: ['git', ...args] });
    git(cwd, ...args);
  };
  const kims = (): string => {
    const root = repo();
    git(root, 'config', 'user.name', 'Kim');
    return root;
  };
  /** What a process that died leaves: its record, under the number of a process that is no more. */
  const recordOf = (root: string) => readdirSync(join(root, '.git')).filter((name) => name.startsWith('ordewell-config-'));
  const crash = (root: string) => {
    const [record] = recordOf(root);
    const gone = spawnSync(process.execPath, ['--version']).pid;
    renameSync(join(root, '.git', record!), join(root, '.git', `ordewell-config-${gone}.json`));
  };

  it('holds several tasks to what was there before the first, whichever ends last and whichever session runs it', async () => {
    const root = kims();
    git(root, 'worktree', 'add', '-q', join(root, '.ordewell', 'w'), '-b', 'w');
    const before = configOf(root);
    const [first, second] = [{}, {}];
    const one = watch();
    const other = watch();

    one.begin([root], first);
    runs(one, first, root, 'config', 'user.name', 'Agent');
    // A second session's task starts on what the first one's agent wrote, in a worktree of the same repository.
    other.begin([join(root, '.ordewell', 'w')], second);
    expect(await one.end([root], first)).toEqual([{ root, identity: [{ key: 'user.name', value: 'Agent', was: 'Kim' }], left: [], others: [] }]);
    expect(configOf(root)).toEqual(before);
    expect(other.end([join(root, '.ordewell', 'w')], second)).toBeNull();
    expect(configOf(root)).toEqual(before);
    expect(recordOf(root)).toEqual([]);
  });

  it('puts back what a second agent sets just as the first one\'s is put back', async () => {
    const root = kims();
    const before = configOf(root);
    const [first, second] = [{}, {}];
    let meanwhile: (() => void) | null = null;
    const one: GitConfigWatch = new GitConfigWatch({
      resolvePath: async () => process.env.PATH ?? '',
      exec: async (file, args, opts) => {
        const done = await defaultExecFile(file, args, opts);
        if (args.includes('--replace-all')) { meanwhile?.(); meanwhile = null; }
        return done;
      },
    });
    one.begin([root], first);
    one.begin([root], second);
    runs(one, first, root, 'config', 'user.name', 'Agent');
    meanwhile = () => runs(one, second, root, 'config', 'user.name', 'Other agent');
    await one.end([root], first);
    expect(git(root, 'config', 'user.name')).toBe('Other agent');
    await one.end([root], second);
    expect(configOf(root)).toEqual(before);
  });

  it('leaves a change made between two runs alone', async () => {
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

  it('gives back what the person set during the run, where an agent wrote over it', async () => {
    const root = kims();
    const one = watch();
    const first = {};
    one.begin([root], first);
    git(root, 'config', 'user.name', 'Kim at work');
    runs(one, first, root, 'config', 'user.name', 'Agent');
    // Told of late, once its command had run already.
    git(root, 'config', 'user.email', 'agent@example.com');
    one.noteCall(first, { command: 'git config user.email agent@example.com' });
    expect(await one.end([root], first)).toEqual([{ root, left: [], others: [], identity: [{ key: 'user.email', value: 'agent@example.com', was: null }, { key: 'user.name', value: 'Agent', was: 'Kim at work' }] }]);
    expect(git(root, 'config', 'user.name')).toBe('Kim at work');
    expect(configOf(root).filter((line) => line.startsWith('user.email'))).toEqual([]);
  });

  it('keeps every key in its place, so an include below it still wins', async () => {
    const root = kims();
    const include = join(tempDir(), 'work');
    git(root, 'config', '--file', include, 'user.name', 'Kim at work');
    git(root, 'config', 'include.path', include);
    const before = readFileSync(join(root, '.git', 'config'), 'utf8');
    const one = watch();
    const first = {};
    one.begin([root], first);
    runs(one, first, root, 'config', 'user.name', 'Agent');
    await one.end([root], first);
    expect(readFileSync(join(root, '.git', 'config'), 'utf8')).toBe(before);
    expect(git(root, 'config', 'user.name')).toBe('Kim at work');
  });

  it('finds an identity written into the file by hand', async () => {
    const root = kims();
    const file = join(root, '.git', 'config');
    const one = watch();
    const first = {};
    one.begin([root], first);
    const content = `${readFileSync(file, 'utf8')}[user]\n\temail = agent@example.com\n`;
    one.noteCall(first, { file_path: file, content });
    writeFileSync(file, content);
    expect((await one.end([root], first))?.[0]?.identity).toEqual([{ key: 'user.email', value: 'agent@example.com', was: null }]);
    expect(git(root, 'config', '--local', '--list')).not.toContain('user.email');
  });

  it('says when git would not put it back, with git\'s own words', async () => {
    const root = repo();
    const one = watch();
    const first = {};
    one.begin([root], first);
    runs(one, first, root, 'config', 'user.name', 'Agent');
    writeFileSync(join(root, '.git', 'config.lock'), '');
    const [change] = (await one.end([root], first)) ?? [];
    expect(change?.refused).toMatch(/lock/);
    expect(gitConfigNotice('While task "Fix it" ran', change!, 'your repository\'s git config')).toMatch(/could not put it back \(git said: .*lock/);
  });

  it('puts back every value of a key, one with no value and one that was removed', async () => {
    const root = repo();
    write(root, { '.git/config': `${readFileSync(join(root, '.git', 'config'), 'utf8')}[user]\n\tuseConfigOnly\n\tname = A\n\tname = -B \n\tsigningkey = "k;1"\n` });
    const one = watch();
    const first = {};
    const before = git(root, 'config', '--local', '--get-all', 'user.name');
    one.begin([root], first);
    runs(one, first, root, 'config', '--local', '--unset-all', 'user.name');
    runs(one, first, root, 'config', '--local', 'user.useConfigOnly', 'false');
    runs(one, first, root, 'config', '--local', 'user.signingkey', 'other');
    const [change] = (await one.end([root], first)) ?? [];
    expect(git(root, 'config', '--local', '--get-all', 'user.name')).toBe(before);
    expect(git(root, 'config', '--local', '--type=bool', 'user.useConfigOnly')).toBe('true');
    expect(git(root, 'config', '--local', 'user.signingkey')).toBe('k;1');
    const notice = gitConfigNotice('While task "Fix it" ran', change!, 'your repository\'s git config');
    expect(notice).toContain('user.name was removed, user.signingkey was changed, user.useconfigonly was changed');
    expect(notice).not.toContain('other');
  });

  it('puts back what the agent of a process that died had set, once, and leaves no record', async () => {
    const root = kims();
    const before = configOf(root);
    const dead = watch();
    const lost = {};
    dead.begin([root], lost);
    runs(dead, lost, root, 'config', 'user.name', 'Agent');
    // This process forgets it, as the next one never knew it; what is on disk is as the crash left it.
    const kept = readFileSync(join(root, '.git', recordOf(root)[0]!), 'utf8');
    if (process.platform !== 'win32') expect(statSync(join(root, '.git', recordOf(root)[0]!)).mode & 0o077).toBe(0);
    await dead.end([root], lost);
    write(root, { [`.git/ordewell-config-${process.pid}.json`]: kept });
    crash(root);
    git(root, 'config', 'user.name', 'Agent');

    const next = watch();
    expect(await next.recover([root])).toEqual([{ root, identity: [{ key: 'user.name', value: 'Agent', was: 'Kim' }], left: [], others: [] }]);
    expect(configOf(root)).toEqual(before);
    expect(recordOf(root)).toEqual([]);
    expect(next.recover([root])).toBeNull();
  });

  /** A record of a process that is alive, the one that started this test's, whose agent set a name. */
  const another = (root: string) => {
    write(root, { [`.git/ordewell-config-${process.ppid}.json`]: JSON.stringify({ seen: [readFileSync(join(root, '.git', 'config'), 'utf8')], calls: ['git config user.name Agent'] }) });
    git(root, 'config', 'user.name', 'Agent');
  };

  it('never puts back the name another process\'s agent set, which was there as its own task began', async () => {
    const root = kims();
    another(root);
    const one = watch();
    const first = {};
    one.begin([root], first);
    // That process ends its task first.
    git(root, 'config', 'user.name', 'Kim');
    await one.end([root], first);
    expect(git(root, 'config', 'user.name')).toBe('Kim');
    expect(recordOf(root)).toEqual([`ordewell-config-${process.ppid}.json`]);
  });

  it('puts the identity back where the number of the process that died was handed on, and tells of nothing else', async () => {
    const root = kims();
    another(root);
    git(root, 'config', 'core.hooksPath', '.husky/_');
    const one = watch();
    expect(await one.recover([root])).toEqual([{ root, identity: [{ key: 'user.name', value: 'Agent', was: 'Kim' }], left: [], others: [] }]);
    expect(git(root, 'config', 'user.name')).toBe('Kim');
    expect(await one.recover([root])).toEqual([]);
    git(root, 'config', 'user.name', 'Kim at work');
    expect(await one.recover([root])).toEqual([]);
    expect(git(root, 'config', 'user.name')).toBe('Kim at work');
  });

  it('reads past a record that is no record', async () => {
    const root = kims();
    write(root, { '.git/ordewell-config-999999999.json': '{"seen":1' });
    const one = watch();
    expect(one.recover([root])).toBeNull();
    expect(existsSync(join(root, '.git', 'config'))).toBe(true);
  });

  it('watches nothing in a folder git does not know', async () => {
    const one = watch();
    const first = {};
    const dir = tempDir();
    one.begin([dir], first);
    expect(one.end([dir], first)).toBeNull();
  });
});

describe.skipIf(!hasGit)('a session opened after the one before it died in the middle of a task', () => {
  it('puts the person\'s identity back as it opens, and says so', async () => {
    const root = repo();
    git(root, 'config', 'user.name', 'Kim');
    git(root, 'config', 'user.email', 'kim@example.com');
    const before = configOf(root);
    // A process of its own, killed outright once its agent has set the identity.
    const bundle = join(tempDir(), 'crash.cjs');
    buildSync({
      stdin: {
        resolveDir: __dirname, loader: 'ts', contents: `
          import { execFileSync } from 'child_process';
          import { GitConfigWatch } from '../gitConfigWatch';
          import { defaultExecFile } from '../gitExec';
          const root = process.argv[2];
          const watch = new GitConfigWatch({ exec: defaultExecFile, resolvePath: async () => process.env.PATH ?? '' });
          const task = {};
          watch.begin([root], task);
          watch.noteCall(task, { command: 'git config user.name Agent' });
          execFileSync('git', ['config', 'user.name', 'Agent'], { cwd: root });
          process.kill(process.pid, 'SIGKILL');
        `,
      },
      outfile: bundle, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent',
    });
    const died = spawnSync(process.execPath, [bundle, root], { encoding: 'utf8' });
    expect(died.status, died.stderr).not.toBe(0);
    expect(git(root, 'config', 'user.name')).toBe('Agent');

    const { notices } = harness(root, [change('t1', 1)], {});
    await vi.waitFor(() => expect(notices.filter((n) => n.level === 'warn').map((n) => n.message)).toEqual([expect.stringMatching(/^Before this session opened[\s\S]*user\.name was set to "Agent"\. Ordewell put it back as it was\./)]));
    expect(configOf(root)).toEqual(before);
  });
});
