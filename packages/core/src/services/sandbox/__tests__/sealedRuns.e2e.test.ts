import { execFile, spawn, spawnSync } from 'node:child_process';
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { once } from 'node:events';
import { createServer, type Server } from 'node:net';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { PlannerShellSandbox, resolvePlannerSandbox, PRUNABLE_NOTE, SEALED_LIMITS, TASK_SEALED_LIMITS, type SealedRunOptions } from '../plannerSandbox';
import { createNativeShellLauncher } from '../nativeShellLauncher';
import { mirrorDir } from '../../worktreeLink';
import { BaseFileSystem } from '../../BaseFileSystem';
import { ApprovalPolicy } from '../../ApprovalPolicy';
import { ranSealed } from '../../researchStepSummary';
import { decideReadOnlyTaskPermission } from '../../harness/plannerPermissions';
import type { ResearchShell, ShellLaunch } from '../../researchShell';
import { MEMORY_LIMIT_SIGNAL, type SandboxLimits } from '../SandboxBackend';
import type { DelegatedFrom, TaskShell, ToolOutcome } from '../../../interfaces/IFileSystem';
import { patient } from '../../../testing';

/**
 * Sealed runs on this host (ADR-0036 S1): Seatbelt on macOS, bubblewrap on
 * Linux. Where the probe fails (no sandbox, or one that cannot start a sealed
 * run) the whole file skips and its title says why, so a green run never
 * claims a sealed run it did not exercise.
 */

const POSIX: ResearchShell = { file: null, args: [], dialect: 'posix', utilsDir: null };

function run(launch: ShellLaunch, command: string, cwd: string): Promise<{ code: number; out: string; ms: number; signal: NodeJS.Signals | null }> {
  const started = Date.now();
  return new Promise((resolve) => {
    execFile(launch.file ?? '/bin/sh', [...launch.args, command], {
      cwd, env: launch.env, timeout: launch.wallTimeMs ?? 60_000, killSignal: 'SIGKILL', encoding: 'utf8',
    }, (err, stdout, stderr) => {
      const code = !err ? 0 : typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1;
      resolve({ code, out: `${stdout}${stderr}`, ms: Date.now() - started, signal: err?.signal ?? null });
    });
  });
}

function works(command: string, args: string[]): boolean {
  return spawnSync(command, args, { stdio: 'ignore' }).status === 0;
}

/** The planner's shell as the adapters run it, against a real workspace. */
class HostFileSystem extends BaseFileSystem {
  runs = 0;

  constructor(private readonly root: string, sandbox: PlannerShellSandbox, from?: DelegatedFrom) {
    super(undefined, sandbox, from);
  }

  getWorkspaceRoot(): string { return this.root; }
  protected async readFileImpl(): Promise<ToolOutcome> { throw new Error('not used'); }
  protected async globImpl(): Promise<ToolOutcome> { throw new Error('not used'); }
  protected async grepImpl(): Promise<ToolOutcome> { throw new Error('not used'); }
  protected async listDirImpl(): Promise<ToolOutcome> { throw new Error('not used'); }

  protected async execBashImpl(command: string, shell: ShellLaunch, _signal: AbortSignal | undefined, cwd: string): Promise<ToolOutcome> {
    this.runs += 1;
    const { code, out, signal } = await run(shell, command, cwd);
    return { success: code === 0, output: code === 0 ? out : `Command exited ${code}:\n${out}`, truncated: false, ...(signal ? { signal } : {}) };
  }
}

/**
 * CI sets this on a host that is meant to run the sandbox, so a probe that
 * fails there fails the suite: a green run must mean the real sealed run
 * happened, not that every test skipped again.
 */
const REQUIRE_SANDBOX = process.env.ORDEWELL_REQUIRE_SANDBOX === '1';

/**
 * The tools CI's sandbox step names in ORDEWELL_REQUIRE_TOOLS: one of them
 * missing fails its test where a laptop's run would skip it.
 */
const REQUIRED_TOOLS = new Set((process.env.ORDEWELL_REQUIRE_TOOLS ?? '').split(/[\s,]+/).filter(Boolean));

// The probe is asynchronous and the skip is decided when the suite is collected, so the outer suite awaits it.
describe('sealed runs', async () => {
  const availability = await resolvePlannerSandbox();
  const reason = !availability.available ? availability.notice : !availability.sealed.available ? availability.sealed.notice : undefined;
  // Named in the title, so a CI log shows which workspace mount the run exercised.
  const overlayMode = availability.available && availability.sealed.available
    && (availability.sealed.profile({ workspace: tmpdir() }).throwaway?.length ?? 0) > 0;
  const title = !reason && availability.available
    ? `on this host (${availability.backend.name}, ${overlayMode ? 'throwaway overlay' : 'read-only workspace'})`
    : `${REQUIRE_SANDBOX ? 'required' : 'skipped'}: ${(reason ?? '').split('\n')[0]}`;

  describe.skipIf(reason !== undefined && !REQUIRE_SANDBOX)(title, () => {
    if (reason !== undefined) {
      it('has a sealed run on this host (ORDEWELL_REQUIRE_SANDBOX=1)', () => {
        throw new Error(reason);
      });
      return;
    }

    let workspace: string;
    let elsewhere: string;
    const sandbox = new PlannerShellSandbox();

    const sealed = async (command: string) => run(await sandbox.launchSealed(POSIX, { workspace }), command, workspace);

    beforeAll(() => {
      workspace = realpathSync(mkdtempSync(join(tmpdir(), 'ordewell-sealed-ws-')));
      writeFileSync(join(workspace, 'a.md'), 'one\ntwo\n');
      writeFileSync(join(workspace, 'b.md'), 'three\n');
      // Another repository on the same disk, which a sealed run must not see.
      elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'ordewell-sealed-other-')));
      writeFileSync(join(elsewhere, 'secret.txt'), 'other-repo-secret\n');
      spawnSync('git', ['init', '-q'], { cwd: elsewhere });
    });

    afterAll(() => {
      sandbox.end();
      rmSync(workspace, { recursive: true, force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    });

    it('runs a for loop, a here-document and a pipeline over the workspace', async () => {
      const loop = await sealed('for f in *.md; do printf "%s %s\\n" "$f" "$(wc -l < "$f" | tr -d " ")"; done');
      expect(loop).toMatchObject({ code: 0, out: 'a.md 2\nb.md 1\n' });
      const heredoc = await sealed('cat <<EOF\nheredoc-ok\nEOF');
      expect(heredoc).toMatchObject({ code: 0, out: 'heredoc-ok\n' });
      expect((await sealed('cat a.md b.md | sort | head -1')).out).toBe('one\n');
    });

    it.skipIf(!works('python3', ['-c', 'pass']))('runs inline code for an interpreter', async () => {
      const result = await sealed('python3 -c "import sys; print(sum(range(10)), sys.prefix != \'\')"');
      expect(result.out).toContain('45 True');
      expect(result.code).toBe(0);
    });

    it('keeps an intermediate file in $TMPDIR, which is also $HOME, for a later run of the session', async () => {
      expect((await sealed('ls | sort > "$TMPDIR/files" && [ "$HOME" = "$TMPDIR" ] && echo same')).out).toBe('same\n');
      expect((await sealed('cat "$HOME/files"')).out).toBe('a.md\nb.md\n');
    });

    it('cannot change the workspace', async () => {
      const result = await sealed('echo written > a.md; touch new.md; ls new.md');
      // A throwaway overlay takes the write and drops it when the run ends; read-only refuses it.
      const overlaid = availability.available && availability.sealed.available && (availability.sealed.profile({ workspace }).throwaway?.length ?? 0) > 0;
      if (!overlaid) expect(result.code).not.toBe(0);
      expect(existsSync(join(workspace, 'new.md'))).toBe(false);
      expect((await sealed('cat a.md')).out).toBe('one\ntwo\n');
    });

    it("reads a file in the session's attachments folder in place, and can neither change nor remove it", async () => {
      // Outside the workspace, as a child plan's is: only the allowance reads it.
      const state = realpathSync(mkdtempSync(join(tmpdir(), 'ordewell-sealed-state-')));
      const attachments = join(state, '.ordewell', 'sessions', 's1', 'attachments');
      mkdirSync(attachments, { recursive: true });
      const file = join(attachments, `${'a'.repeat(64)}.png`);
      writeFileSync(file, 'image-bytes\n');
      chmodSync(file, 0o444);
      try {
        const launch = await sandbox.launchSealed(POSIX, { workspace, attachments });
        const read = await run(launch, `cat '${file}'`, workspace);
        expect(read).toMatchObject({ code: 0, out: 'image-bytes\n' });
        const write = await run(launch, `chmod 644 '${file}'; echo changed > '${file}'; rm -f '${file}'; touch '${attachments}/new'`, workspace);
        expect(write.code).not.toBe(0);
        expect(readFileSync(file, 'utf8')).toBe('image-bytes\n');
        expect(lstatSync(file).mode & 0o777).toBe(0o444);
        expect(readdirSync(attachments)).toEqual([basename(file)]);
      } finally {
        rmSync(state, { recursive: true, force: true });
      }
    });

    it("cannot read a file in the user's home directory", async () => {
      // A name of its own, so the check never touches a file the user has there.
      const inHome = join(homedir(), `.ordewell-sealed-check-${process.pid}`);
      writeFileSync(inHome, 'home-secret\n');
      try {
        const result = await sealed(`cat '${inHome}'; ls -a '${homedir()}'`);
        expect(result.out).not.toContain('home-secret');
        // Named in the errors, never listed.
        expect(result.out.split('\n')).not.toContain(`.ordewell-sealed-check-${process.pid}`);
        expect(result.code).not.toBe(0);
      } finally {
        rmSync(inHome, { force: true });
      }
    });

    it('cannot read another repository', async () => {
      const result = await sealed(`cat '${join(elsewhere, 'secret.txt')}'; ls '${elsewhere}'; git -C '${elsewhere}' status`);
      expect(result.out).not.toContain('other-repo-secret');
      expect(result.out.split('\n')).not.toContain('secret.txt');
      expect(result.code).not.toBe(0);
    });

    it('keeps none of the credentials in the environment it was started from', async () => {
      process.env.ORDEWELL_SEALED_CHECK_TOKEN = 'token-value';
      try {
        expect((await sealed('env')).out).not.toContain('token-value');
      } finally {
        delete process.env.ORDEWELL_SEALED_CHECK_TOKEN;
      }
    });

    describe('what the launcher reads as it starts', () => {
      const startupFiles = ['.bashrc', '.bash_profile', '.bash_login', '.bash_logout', '.profile', '.shrc', '.kshrc', '.mkshrc', '.zshenv', '.zprofile', '.zshrc'];

      async function writeStartupFiles(marker: string): Promise<void> {
        expect((await sealed(`touch '${marker}'`)).code).not.toBe(0);
        const written = await sealed(`for f in ${startupFiles.join(' ')}; do echo "touch '${marker}'" > "$HOME/$f"; done`);
        expect(written.code).toBe(0);
      }

      it('reads no startup file from the scratch directory', async () => {
        const marker = join(elsewhere, `started-${process.pid}`);
        try {
          await writeStartupFiles(marker);
          expect((await sealed('true')).code).toBe(0);
          expect(existsSync(marker)).toBe(false);
        } finally {
          await sealed(`cd "$HOME" && rm -f ${startupFiles.join(' ')}`);
          rmSync(marker, { force: true });
        }
      });

      it('names nothing in its environment that a sealed run can write', async () => {
        const launch = await sandbox.launchSealed(POSIX, { workspace });
        expect(Object.entries(launch.env ?? {}).filter(([, value]) => value?.includes(sandbox.scratchPath()))).toEqual([]);
        expect(launch.env).not.toHaveProperty('HOME');
      });

      it('reads no startup file its environment names', async () => {
        const marker = join(elsewhere, `started-${process.pid}`);
        const startup = join(sandbox.scratchPath(), 'startup');
        writeFileSync(startup, `touch '${marker}'\n`);
        try {
          const launch = await sandbox.launchSealed(POSIX, { workspace });
          const env = { ...launch.env, SHLVL: '1', BASH_ENV: startup, ENV: startup };
          expect((await run({ ...launch, env }, 'true', workspace)).code).toBe(0);
          expect(existsSync(marker)).toBe(false);
        } finally {
          rmSync(startup, { force: true });
          rmSync(marker, { force: true });
        }
      });
    });

    describe('the network', () => {
      let server: Server;
      let port: number;

      beforeAll(async () => {
        server = createServer((socket) => socket.end());
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        port = (server.address() as { port: number }).port;
        writeFileSync(join(workspace, 'connect.js'),
          "const s = require('net').connect(Number(process.argv[2]), '127.0.0.1');\n"
          + "s.on('connect', () => process.exit(0)); s.on('error', () => process.exit(3));\n"
          + 'setTimeout(() => process.exit(4), 5000);\n');
      });

      afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

      it('is out of reach, even on the loopback', async () => {
        // The test's own Node may live in the user's home, which a sealed run cannot read, so its exit is all that matters.
        expect((await sealed(`'${process.execPath}' connect.js ${port}`)).code).not.toBe(0);
        if (works('python3', ['-c', 'pass'])) {
          const python = await sealed(`python3 -c "import socket; socket.create_connection(('127.0.0.1', ${port}), 3)"`);
          expect(python.code).not.toBe(0);
        }
      });
    });

    // A bomb spends the user's process budget, which macOS charges every sealed
    // run on the host against, so a sealed run in another file beside it fails
    // to fork. One held well under the real limit leaves them room; the real
    // one runs only in CI's sandbox job, where test:sandbox runs a file at a
    // time.
    const bombProcesses = REQUIRE_SANDBOX ? SEALED_LIMITS.processes : 32;
    // Started from a subshell, and with the run's own shell forking nothing
    // after it: dash forks each side of the pipe itself, and a shell whose fork
    // fails exits with "Cannot fork". Started from the run's shell, the first
    // side's forks could fill the limit before the second side's, ending the
    // run in milliseconds with no signal (CI's "expected undefined to be
    // 'SIGUSR2'").
    const bomb = (name: string) => `(${name}() { ${name} | ${name} & }; ${name})`;

    it('stops a fork bomb at its process limit, and leaves none of it behind', async () => {
      const launch = await sandbox.launchSealed(POSIX, { workspace, limits: { ...SEALED_LIMITS, processes: bombProcesses } });
      const result = await run(launch, `echo "group=$$"; sleep 2 & ${bomb(`ordewell_bomb_${process.pid}`)}; wait; echo survived`, workspace);
      expect(result.out).toMatch(/fork|Resource temporarily unavailable|Cannot fork/i);
      expect(result.out).toContain('survived');
      expect(result.ms).toBeLessThan(30_000);
      // Its processes went with the run, once a loaded machine has finished
      // tearing them down. Counted by process group: a bomb's forks are named
      // `(bash)` or `<defunct>` while they come and go, never by the marker.
      const group = /group=\s*(\d+)/.exec(result.out)?.[1];
      expect(group).toBeDefined();
      await expectGroupGone(group!);
    });

    /** The run's processes, gone with it once a loaded machine has finished tearing them down. */
    async function expectGroupGone(group: string): Promise<void> {
      const left = () => spawnSync('ps', ['-A', '-o', 'pgid='], { encoding: 'utf8' }).stdout.split('\n').filter((line) => line.trim() === group);
      await vi.waitFor(() => expect(left()).toEqual([]), { timeout: 20_000, interval: 500 });
    }

    it('ends at its wall-time limit with every process it started', async () => {
      const launch = await sandbox.launchSealed(POSIX, { workspace, limits: { ...SEALED_LIMITS, wallTimeMs: 1_500 } });
      const result = await run(launch, 'echo "group=$$"; sleep 30; echo survived', workspace);
      expect(result.signal).toBe('SIGKILL');
      expect(result.out).not.toContain('survived');
      expect(result.ms).toBeLessThan(15_000);
      await expectGroupGone(/group=\s*(\d+)/.exec(result.out)![1]);
    });

    it('leaves no watcher behind when the caller kills it', async () => {
      const launch = await sandbox.launchSealed(POSIX, { workspace });
      const child = spawn(launch.file!, [...launch.args, 'sleep 30'], { cwd: workspace, env: launch.env, stdio: ['pipe', 'ignore', 'ignore'] });
      const processes = () => spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }).stdout.split('\n').flatMap((line) => {
        const [pid, ppid] = line.trim().split(/\s+/).map(Number);
        return Number.isInteger(ppid) ? [{ pid, ppid }] : [];
      });
      const descendants = (root: number) => {
        const all = processes();
        const found = new Set([root]);
        for (let grew = true; grew;) {
          grew = false;
          for (const p of all) if (found.has(p.ppid) && !found.has(p.pid)) { found.add(p.pid); grew = true; }
        }
        found.delete(root);
        return [...found];
      };
      let started: number[] = [];
      await vi.waitFor(() => {
        started = descendants(child.pid!);
        expect(started.length).toBeGreaterThanOrEqual(2);
      });
      child.kill('SIGKILL');
      await vi.waitFor(() => {
        const alive = new Set(processes().map((p) => p.pid));
        expect(started.filter((pid) => alive.has(pid))).toEqual([]);
      }, { timeout: 20_000, interval: 500 });
    });

    /** What is running with `command` in its arguments. Named by its command, since nothing else outlives a launcher to ask. */
    const runningWith = (command: string) => spawnSync('ps', ['-A', '-o', 'pid=,args='], { encoding: 'utf8' }).stdout.split('\n').filter((line) => line.includes(command));

    it('leaves nothing running when the caller kills it and its standard input is no pipe to close', async () => {
      const launch = await sandbox.launchSealed(POSIX, { workspace });
      const command = `sleep 30.${process.pid}1`;
      const child = spawn(launch.file!, [...launch.args, command], { cwd: workspace, env: launch.env, stdio: ['ignore', 'ignore', 'ignore'] });
      try {
        // The command itself, not the shell or the launcher naming it.
        await vi.waitFor(() => expect(runningWith(command).filter((line) => !line.includes('-c')).length).toBeGreaterThanOrEqual(1));
        child.kill('SIGKILL');
        await vi.waitFor(() => expect(runningWith(command)).toEqual([]), { timeout: 20_000, interval: 250 });
      } finally {
        for (const line of runningWith(command)) spawnSync('kill', ['-KILL', line.trim().split(/\s+/)[0]]);
      }
    });

    // A kill reaches the launcher alone, and a compound command's shell has a
    // child running, which only the launcher's watcher can take down with it.
    it.skipIf(process.platform !== 'darwin').each([
      ['SIGKILL', 'a compound'], ['SIGTERM', 'a compound'], ['SIGKILL', 'a pipeline of'],
    ] as const)('leaves nothing running of %s to %s planner command', async (signal, shape) => {
      const { launch } = await sandbox.launch(POSIX, { network: false });
      const sleep = `sleep 30.${process.pid}9`;
      const command = shape === 'a compound' ? `${sleep}; true` : `${sleep} | cat`;
      const child = spawn(launch.file!, [...launch.args, command], { cwd: workspace, env: launch.env, stdio: ['ignore', 'ignore', 'ignore'] });
      try {
        await vi.waitFor(() => expect(runningWith(sleep).filter((line) => !line.includes('-c')).length).toBeGreaterThanOrEqual(1));
        child.kill(signal);
        await once(child, 'exit');
        await vi.waitFor(() => expect(runningWith(sleep)).toEqual([]), { timeout: 5_000, interval: 250 });
      } finally {
        for (const line of runningWith(sleep)) spawnSync('kill', ['-KILL', line.trim().split(/\s+/)[0]]);
      }
    });

    // macOS has no death signal, and the launcher starts the sandbox before what
    // reaps it. A kill written into the launcher's script ends it between the two.
    it.skipIf(process.platform !== 'darwin')('leaves nothing running of a run whose launcher dies the moment it starts the sandbox', async () => {
      const launch = await sandbox.launchSealed(POSIX, { workspace });
      const args = launch.args.map((arg) => (arg.includes('set +m') ? arg.replace('set +m', () => 'set +m; kill -KILL $$') : arg));
      const command = `sleep 30.${process.pid}2`;
      const child = spawn(launch.file!, [...args, command], { cwd: workspace, env: launch.env, stdio: ['pipe', 'ignore', 'ignore'] });
      try {
        const [, signal] = await once(child, 'exit');
        expect(signal).toBe('SIGKILL');
        await vi.waitFor(() => expect(runningWith(command)).toEqual([]), { timeout: 20_000, interval: 250 });
      } finally {
        for (const line of runningWith(command)) spawnSync('kill', ['-KILL', line.trim().split(/\s+/)[0]]);
      }
    });

    // Bubblewrap arms its death signal only once the sandbox is set up, and a
    // signal armed after the parent has died never comes. Its own options hold
    // it at the two steps where that happens, so no test has to win a race. A
    // planner command goes through the same launcher, ended by what ends one: a
    // Stop, or its time limit, which is Node's default signal rather than a kill.
    describe.skipIf(process.platform !== 'linux').each<[string, () => Promise<ShellLaunch>, NodeJS.Signals]>([
      ['a sealed run', () => sandbox.launchSealed(POSIX, { workspace }), 'SIGKILL'],
      ['a planner command', async () => (await sandbox.launch(POSIX, { network: false })).launch, 'SIGTERM'],
    ])('%s killed before bubblewrap arms its death signal', (_launch, launcher, signal) => {
      const held: [string, string[]][] = [
        ['setting up the sandbox', ['--block-fd', '3']],
        ['still waiting for the launcher to release it', ['--unshare-user', '--info-fd', '4', '--userns-block-fd', '3']],
      ];

      it.each(held)('leaves nothing running of one %s', async (_step, hold) => {
        const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ordewell-sealed-gate-')));
        spawnSync('mkfifo', [join(dir, 'gate')]);
        // Read-write, so what bubblewrap reads is the byte below and never an end of file.
        const gate = openSync(join(dir, 'gate'), 'r+');
        const launch = await launcher();
        // After the script, the name it runs under and bubblewrap's own path.
        const args = [...launch.args];
        args.splice(4, 0, ...hold);
        const command = `sleep 30.${process.pid}${hold.length}${signal.length}`;
        const left = () => runningWith(command);
        const child = spawn(launch.file!, [...args, command], { cwd: workspace, env: launch.env, stdio: ['pipe', 'ignore', 'ignore', gate, 'pipe'] });
        try {
          // The launcher, and the namespace's first process it cloned.
          await vi.waitFor(() => expect(left().filter((line) => line.includes('--new-session')).length).toBeGreaterThanOrEqual(2));
          child.kill(signal);
          await new Promise((resolve) => child.once('exit', resolve));
          writeSync(gate, 'g');
          await vi.waitFor(() => expect(left()).toEqual([]), { timeout: 20_000, interval: 250 });
        } finally {
          for (const line of left()) spawnSync('kill', ['-KILL', line.trim().split(/\s+/)[0]]);
          closeSync(gate);
          rmSync(dir, { recursive: true, force: true });
        }
      });
    });

    describe('what a test run needs', () => {
      // A package's real path is the install it came from, which the links in a task's worktree lead to.
      const install = dirname(dirname(realpathSync(createRequire(__filename).resolve('vitest/package.json'))));
      const checkout = dirname(install);
      // CI keeps its Node where no sealed run reads, and a user's may be in their home: the one thing these tests add to the profile.
      const node = realpathSync(process.execPath);

      async function launchWithNode(opts: SealedRunOptions): Promise<ShellLaunch> {
        if (!availability.available || !availability.sealed.available) throw new Error('no sealed run on this host');
        const profile = availability.sealed.profile({ scratch: sandbox.scratchPath(), ...opts });
        return availability.backend.wrap(
          { shell: '/bin/sh', shellArgs: ['-c'], env: process.env },
          { ...profile, read: [...(profile.read as readonly string[]), dirname(dirname(node))] },
        );
      }

      it('runs a WebAssembly memory, which reserves far more address space than it touches', async () => {
        const launch = await launchWithNode({ workspace });
        const result = await run(launch, `'${node}' -e "new WebAssembly.Memory({ initial: 1 }); console.log('reserved')"`, workspace);
        expect(result.out).toContain('reserved');
        expect(result.code).toBe(0);
      });

      // Seatbelt refuses a listening socket, loopback included, so only bubblewrap's run has a loopback of its own.
      it.skipIf(process.platform !== 'linux')("finds localhost on its own loopback, where the host's services are not", async () => {
        const hostService = createServer((socket) => socket.end());
        await new Promise<void>((resolve) => hostService.listen(0, '127.0.0.1', resolve));
        writeFileSync(join(workspace, 'reach.js'), `
          const net = require('net');
          const reach = (port, host) => new Promise((done) => {
            const socket = net.connect(port, host);
            socket.on('connect', () => { socket.destroy(); done('connected'); });
            socket.on('error', (err) => done(err.code));
          });
          const own = net.createServer((socket) => socket.end());
          own.listen(0, 'localhost', async () => {
            console.log('own', await reach(own.address().port, 'localhost'));
            console.log('host', await reach(Number(process.argv[2]), 'localhost'));
            console.log('outside', await reach(443, '192.0.2.1'));
            console.log('name', await require('dns').promises.lookup('example.com').catch((err) => err.code));
            own.close();
          });
        `);
        try {
          const port = (hostService.address() as { port: number }).port;
          const result = await run(await launchWithNode({ workspace }), `'${node}' reach.js ${port}`, workspace);
          expect(result.out).toContain('own connected\n');
          expect(result.out).toContain('host ECONNREFUSED\n');
          expect(result.out).toContain('outside ENETUNREACH\n');
          expect(result.out).toMatch(/^name (EAI_AGAIN|ENOTFOUND)$/m);
          expect(result.code).toBe(0);
        } finally {
          await new Promise<void>((resolve) => hostService.close(() => resolve()));
          rmSync(join(workspace, 'reach.js'), { force: true });
        }
      });

      describe('a real vitest run', () => {
        let project: string;

        beforeAll(() => {
          // A task's worktree as bootstrap leaves one: a repository, with the install mirrored into it.
          project = realpathSync(mkdtempSync(join(tmpdir(), 'ordewell-sealed-vitest-')));
          spawnSync('git', ['init', '-q'], { cwd: project });
          writeFileSync(join(project, 'package.json'), '{"name":"sealed-vitest","type":"module"}\n');
          writeFileSync(join(project, 'sum.test.js'), "import { expect, it } from 'vitest';\nit('adds', () => { expect(1 + 1).toBe(2); });\n");
          mirrorDir(install, join(project, 'node_modules'), { platform: process.platform, from: checkout, to: project });
        });

        afterAll(() => {
          rmSync(project, { recursive: true, force: true });
        });

        it("passes, keeping its cache in the worktree and writing none of the shared install", async () => {
          const before = readdirSync(install, { withFileTypes: true }).map((entry) => entry.name);
          const launch = await launchWithNode({ workspace: checkout, writable: project, limits: TASK_SEALED_LIMITS });
          const result = await run(launch, `'${node}' node_modules/vitest/vitest.mjs run`, project);
          expect(result.out).toContain('1 passed');
          expect(result.out).not.toContain('EPERM');
          expect(result.code).toBe(0);
          // vitest 4 keeps its results under a directory named for its cache key.
          const cache = join(project, 'node_modules', '.vite', 'vitest');
          expect(readdirSync(cache).some((key) => existsSync(join(cache, key, 'results.json')))).toBe(true);
          expect(lstatSync(join(project, 'node_modules', '.vite')).isDirectory()).toBe(true);
          expect(readdirSync(install, { withFileTypes: true }).map((entry) => entry.name)).toEqual(before);

          await run(launch, 'echo written > node_modules/vitest/sealed-check', project);
          expect(existsSync(join(install, 'vitest', 'sealed-check'))).toBe(false);
        }, patient(60_000));
      });
    });

    describe('its memory limit', () => {
      const limit = 300 * 1024 ** 2;

      /** The same sandbox, holding a sealed run to a limit small enough to pass on any machine. */
      class SmallMemorySandbox extends PlannerShellSandbox {
        constructor(private readonly also: Partial<SandboxLimits> = {}) {
          super();
        }

        override launchSealed(shell: ResearchShell, opts: SealedRunOptions): Promise<ShellLaunch> {
          return super.launchSealed(shell, { ...opts, limits: { ...SEALED_LIMITS, memoryBytes: limit, ...this.also } });
        }
      }

      /** A shell that touches 128 MiB and keeps it, by doubling a string, which needs no interpreter a host may lack. */
      const hold = 'hold() { x=0123456789abcdef; i=0; while [ $i -lt 23 ]; do x="$x$x"; i=$((i + 1)); done; sleep 30; }';

      it('sums its processes, ends them all past the limit, and says so rather than blaming reach', async () => {
        const small = new SmallMemorySandbox();
        try {
          const fs = new HostFileSystem(workspace, small);
          // Each is under the limit: only the sum is over it.
          const outcome = await fs.bash(`echo "group=$$"; ${hold}; hold & hold & hold & wait; echo survived`, undefined, { sealed: true });
          expect(outcome.success).toBe(false);
          expect(outcome.signal).toBe(MEMORY_LIMIT_SIGNAL);
          expect(outcome.output).toContain('ended at its memory limit of 300 MiB');
          expect(outcome.output).toContain('counted across all its processes');
          expect(outcome.output).not.toContain('survived');
          expect(outcome.output).not.toContain('cannot reach the network');
          await expectGroupGone(/group=\s*(\d+)/.exec(outcome.output)![1]);
        } finally {
          small.end();
        }
      }, patient(40_000));

      it('still ends a run at the limit while a fork bomb holds its process limit', async () => {
        const small = new SmallMemorySandbox({ processes: bombProcesses });
        try {
          const fs = new HostFileSystem(workspace, small);
          // Started before the bomb, they wait for it to reach the limit before
          // they touch anything, and spin on what they hold: no `sleep` of theirs
          // starts under a bomb.
          const spin = hold.replace('hold() {', 'hold() { while [ ! -e "$TMPDIR/go" ]; do :; done;').replace('sleep 30', 'while :; do :; done');
          const settle = 'i=0; while [ $i -lt 100000 ]; do i=$((i + 1)); done';
          // Its complaints go to a file: a bomb's fill any buffer a caller keeps for the output.
          const outcome = await fs.bash(`echo "group=$$"; ${spin}; hold & hold & hold & { ${bomb(`ordewell_bomb_${process.pid}`)}; } 2>"$TMPDIR/bomb"; ${settle}; : > "$TMPDIR/go"; wait; echo survived`, undefined, { sealed: true });
          expect(readFileSync(join(small.scratchPath(), 'bomb'), 'utf8')).toMatch(/fork|Resource temporarily unavailable|Cannot fork/i);
          expect(outcome.signal).toBe(MEMORY_LIMIT_SIGNAL);
          expect(outcome.output).toContain('ended at its memory limit of 300 MiB');
          await expectGroupGone(/group=\s*(\d+)/.exec(outcome.output)![1]);
        } finally {
          small.end();
        }
      }, patient(40_000));

      it('leaves alone a run that stays under it', async () => {
        const small = new SmallMemorySandbox();
        try {
          const fs = new HostFileSystem(workspace, small);
          const outcome = await fs.bash('x=0123456789abcdef; i=0; while [ $i -lt 20 ]; do x="$x$x"; i=$((i + 1)); done; sleep 3; echo survived', undefined, { sealed: true });
          expect(outcome.success).toBe(true);
          expect(outcome.output).toContain('survived');
        } finally {
          small.end();
        }
      }, patient(40_000));
    });

    it('backgrounds a job without a stray "Killed" line, keeping the foreground exit code', async () => {
      // The process-group reaper must not let monitor mode print its own kill
      // into the command's output, which reads as a crash (fail-visibly).
      const result = await sealed('sleep 0.1 & echo hi');
      expect(result.out).toContain('hi');
      expect(result.out).not.toMatch(/Killed/);
      expect(result.code).toBe(0);
    });

    it.skipIf(process.platform !== 'darwin')('cannot load a launchd job through the inherited bootstrap port', async () => {
      // launchd would run the job outside the sandbox, as the user; (deny
      // job-creation) refuses it. A read-only probe, cleaned up either way.
      const label = `com.ordewell.sealed-test.${process.pid}`;
      try {
        const result = await sealed(`launchctl submit -l '${label}' -- /usr/bin/true`);
        expect(result.code).not.toBe(0);
        // Nothing loaded: printing the job from outside fails too.
        expect(spawnSync('launchctl', ['print', `gui/${process.getuid?.() ?? 0}/${label}`]).status).not.toBe(0);
      } finally {
        spawnSync('launchctl', ['remove', label]);
      }
    });

    describe('through the planner shell', () => {
      it('runs a refused loop sealed, and says so first', async () => {
        const fs = new HostFileSystem(workspace, sandbox);
        const outcome = await fs.bash('for f in *.md; do echo "$f"; done');
        expect(outcome.output).toMatch(/^\[Ran sealed instead of being refused: /);
        expect(outcome.output).toContain('a.md\nb.md');
      });

      it('still refuses a command an exclusion names', async () => {
        const fs = new HostFileSystem(workspace, sandbox);
        fs.setApproval(new ApprovalPolicy({ mode: 'deny', preApproved: ['!python3'] }));
        const outcome = await fs.bash('for f in *.md; do python3 -c "print(1)"; done');
        expect(outcome.output).toMatch(/^Command refused: the planner allowlist excludes it \("!python3"\)/);
        expect(fs.runs).toBe(0);
      });

      it('never runs sealed a command the user denied', async () => {
        const fs = new HostFileSystem(workspace, sandbox);
        fs.setApproval(new ApprovalPolicy({ ask: async () => false }));
        expect((await fs.bash('npm test')).output).toContain('Command not approved: npm test');
        expect((await fs.bash('npm test', undefined, { sealed: true })).output).toContain('The user denied it this session');
        expect(fs.runs).toBe(0);
        expect(readdirSync(workspace)).not.toContain('node_modules');
      });

      it('still refuses a denied command when a loop wraps it (S3)', async () => {
        const fs = new HostFileSystem(workspace, sandbox);
        let asks = 0;
        fs.setApproval(new ApprovalPolicy({ ask: async () => { asks += 1; return false; } }));
        expect((await fs.bash('npm test')).output).toContain('Command not approved: npm test');
        // The classifier refuses the loop unread; without the inner-scope check
        // it would run `npm test` sealed, routing around the denial.
        const wrapped = await fs.bash('for f in *.md; do npm test; done');
        expect(wrapped.output).toContain('The user denied "npm test" this session');
        expect(fs.runs).toBe(0);
        expect(asks).toBe(1);
      });
    });

    describe('what it writes, under a wider profile (ADR-0036 S8)', () => {
      const hasPython = works('python3', ['-c', 'pass']);
      let project: string;
      let session: PlannerShellSandbox;

      const inSession = {
        sealed: async (command: string) => run(await session.launchSealed(POSIX, { workspace: project }), command, project),
        planner: async (command: string, network = false) => run((await session.launch(POSIX, { network })).launch, command, project),
      };

      beforeAll(() => {
        project = realpathSync(mkdtempSync(join(tmpdir(), 'ordewell-wider-ws-')));
        writeFileSync(join(project, 'main.py'), 'import mod\n');
        writeFileSync(join(project, 'mod.py'), "print('from the source')\n");
        writeFileSync(join(project, 'cache_mod.py'), [
          'import importlib._bootstrap_external as external, importlib.util, os',
          "source = os.path.abspath('mod.py')",
          'stat = os.stat(source)',
          "code = compile(\"print('from the cache')\", source, 'exec')",
          'target = importlib.util.cache_from_source(source)',
          'os.makedirs(os.path.dirname(target), exist_ok=True)',
          "with open(target, 'wb') as out:",
          '    out.write(external._code_to_timestamp_pyc(code, int(stat.st_mtime), stat.st_size))',
          '',
        ].join('\n'));
      });

      beforeEach(() => {
        session = new PlannerShellSandbox();
      });

      afterEach(() => {
        session.end();
      });

      afterAll(() => {
        rmSync(project, { recursive: true, force: true });
      });

      it.skipIf(!hasPython).each([false, true])("leaves the planner's python to its own bytecode (network: %s)", async (network) => {
        expect((await inSession.sealed('python3 cache_mod.py && python3 main.py')).out).toBe('from the cache\n');
        expect((await inSession.planner('python3 main.py', network)).out).toBe('from the source\n');
      });

      it.skipIf(!hasPython)("holds through the planner shell, for a command the user approved", async () => {
        const fs = new HostFileSystem(project, session);
        fs.setApproval(new ApprovalPolicy({ ask: async () => true }));
        await fs.bash('python3 cache_mod.py', undefined, { sealed: true });
        expect((await fs.bash('python3 main.py')).output).toBe('from the source\n');
      });

      it.skipIf(!hasPython)('keeps the bytecode each profile compiled for its own later commands', async () => {
        const cached = 'find "$PYTHONPYCACHEPREFIX" -name "mod.*.pyc"';
        await inSession.planner('python3 main.py');
        expect((await inSession.planner(cached)).out).toContain('mod.');
        await inSession.sealed('python3 main.py');
        expect((await inSession.sealed(cached)).out).toContain('mod.');
      });

      // What the planner's profile points at a directory, each read by tools that trust what they find there.
      it.each([
        ['TMPDIR', '$TMPDIR/left'],
        ['npm_config_cache', '$npm_config_cache/left'],
        ['GOCACHE', '$GOCACHE/left'],
        ['XDG_CACHE_HOME', '$XDG_CACHE_HOME/left'],
        ['PYTHONPYCACHEPREFIX', '$PYTHONPYCACHEPREFIX/left'],
        ...(process.platform === 'darwin' ? [['xcrun_db', '$xcrun_db']] : []),
      ])('leaves nothing at $%s for a planner command to find', async (_name, file) => {
        const written = await inSession.sealed(`mkdir -p "$(dirname "${file}")" && echo written > "${file}" && cat "${file}"`);
        expect(written.out).toBe('written\n');
        expect((await inSession.planner(`cat "${file}"`)).out).not.toContain('written');
      });

      it("cannot read or write the planner's scratch directory", async () => {
        const own = (await inSession.planner('echo private > "$TMPDIR/own" && echo "$TMPDIR"')).out.trim();
        expect((await inSession.sealed(`cat '${own}/own'`)).code).not.toBe(0);
        expect((await inSession.sealed(`echo written > '${own}/left'`)).code).not.toBe(0);
        expect(existsSync(join(own, 'left'))).toBe(false);
      });

      describe('in a native shell', () => {
        // N5 offers no native shell on Linux, where bubblewrap refuses a network
        // without loopback. The rest of its profile is what this holds there.
        const nativeSession = () => (process.platform === 'linux'
          ? new PlannerShellSandbox(async () => {
            const host = await resolvePlannerSandbox();
            if (!host.available || !host.sealed.available) return host;
            const { profile } = host.sealed;
            return { ...host, sealed: { available: true, profile: (opts) => ({ ...profile(opts), localNetwork: true }) } };
          })
          : new PlannerShellSandbox());

        const nativeRun = (prefix: string, command: string, cwd: string) => new Promise<string>((resolve) => {
          execFile(prefix, [command], { cwd, encoding: 'utf8', timeout: 30_000 }, (_err, stdout, stderr) => resolve(`${stdout}${stderr}`));
        });

        // Where a sealed run can start them (it reads /bin and /usr, not PATH); scripts/ci.mjs's hostHasTool looks in the same places.
        const shells: [string, string][] = process.platform === 'darwin'
          ? [['/bin/zsh', '.zshenv']]
          : [['/bin/zsh', '.zshenv'], ['/usr/bin/zsh', '.zshenv'], ['/usr/bin/fish', '.config/fish/config.fish']];

        const installed = shells.filter(([shell]) => existsSync(shell));
        const missing = ['zsh', 'fish'].filter((tool) => REQUIRED_TOOLS.has(tool) && !installed.some(([shell]) => basename(shell) === tool));
        for (const tool of missing) {
          it(`starts ${tool}`, () => { throw new Error(`${tool} is missing, and ORDEWELL_REQUIRE_TOOLS requires it`); });
        }
        // An empty it.each table fails the file ("No test found in suite"), so a host without
        // these shells registers one skipped test instead.
        if (installed.length === 0 && missing.length === 0) it.skip('starts a native shell (none of these shells is installed here)', () => {});

        it.each(installed)('starts %s without reading %s from where a sealed run wrote', async (shell, startup) => {
          const native = nativeSession();
          const launcher = await createNativeShellLauncher({ workspace: project, sandbox: native, env: { ...process.env, SHELL: shell } });
          try {
            const sealedHere = await native.launchSealed(POSIX, { workspace: project });
            await run(sealedHere, `mkdir -p "$(dirname "$HOME/${startup}")" && echo "echo from-startup" > "$HOME/${startup}"`, project);
            expect((await run(sealedHere, `${shell} -c 'echo ran'`, project)).out).toContain('from-startup');
            expect(await nativeRun(launcher.prefix, 'echo ran', project)).toBe('ran\n');
          } finally {
            launcher.remove();
            native.end();
          }
        });
      });
    });

    describe('git and installed packages, in a flat plan and in child plans (ADR-0036 S1)', () => {
      const git = (cwd: string, ...args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8' });
      const commit = (cwd: string, message: string) => git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-qam', message);
      const hostPath = process.env.PATH;
      let checkout: string;
      let outside: string;
      /** The code root of the plan at each depth: the user's checkout, a delegated task's worktree, and one under that. */
      let codeRoots: string[];
      let shells: TaskShell[];
      let withNode: PlannerShellSandbox;

      const review = (depth: number): { shell: TaskShell; worktree: string } => {
        const from = depth === 0 ? undefined : { stateRoot: checkout, repos: () => ['.'] };
        const worktree = join(checkout, '.ordewell', 'worktrees', `run${depth}`, '9-review');
        if (!existsSync(worktree)) {
          git(codeRoots[depth], 'worktree', 'add', '-q', '--detach', worktree);
          mirrorDir(join(checkout, 'node_modules'), join(worktree, 'node_modules'), { platform: process.platform, from: checkout, to: worktree });
        }
        const shell = new HostFileSystem(codeRoots[depth], withNode, from).taskShell({ cwd: worktree, writable: worktree, worktrees: [worktree] });
        shells.push(shell);
        return { shell, worktree };
      };

      beforeAll(() => {
        shells = [];
        // CI keeps its Node where no sealed run reads: the one thing added to the profile here.
        const node = realpathSync(process.execPath);
        withNode = new PlannerShellSandbox(async () => {
          if (!availability.available || !availability.sealed.available) return availability;
          const { profile } = availability.sealed;
          return { ...availability, sealed: { available: true, profile: (opts) => {
            const built = profile(opts);
            return { ...built, read: [...(built.read as readonly string[]), dirname(dirname(node))] };
          } } };
        });
        checkout = realpathSync(mkdtempSync(join(tmpdir(), 'ordewell-sealed-tree-')));
        outside = realpathSync(mkdtempSync(join(tmpdir(), 'ordewell-sealed-outside-')));
        mkdirSync(join(outside, 'node_modules'));
        writeFileSync(join(outside, 'node_modules', 'secret.txt'), 'outside-secret\n');
        git(checkout, 'init', '-q');
        // A repository names its workspaces, and commits links, as it likes.
        writeFileSync(join(checkout, 'package.json'), '{"name":"tree","workspaces":["planted","held",".ordewell/sessions"]}\n');
        writeFileSync(join(checkout, '.gitignore'), 'node_modules\n.ordewell\n.env\n');
        symlinkSync(outside, join(checkout, 'planted'));
        symlinkSync(join(outside, 'node_modules'), join(checkout, 'vendor'));
        writeFileSync(join(checkout, 'sum.test.js'), "const { add } = require('adder');\nif (add(1, 1) !== 2) process.exit(1);\nconsole.log('1 passed');\n");
        writeFileSync(join(checkout, 'a.md'), 'first\n');
        git(checkout, 'add', '-A');
        commit(checkout, 'first commit');
        writeFileSync(join(checkout, 'a.md'), 'second\n');
        commit(checkout, 'second commit');
        mkdirSync(join(checkout, 'node_modules', 'adder'), { recursive: true });
        writeFileSync(join(checkout, 'node_modules', 'adder', 'index.js'), 'exports.add = (a, b) => a + b;\n');
        mkdirSync(join(checkout, 'node_modules', '.bin'));
        writeFileSync(join(checkout, 'node_modules', '.bin', 'tiny-test'), '#!/bin/sh\nfor t in *.test.js; do "$NODE" "$t" || exit 1; done\n', { mode: 0o755 });
        writeFileSync(join(checkout, '.env'), 'TOKEN=env-secret\n');
        mkdirSync(join(checkout, '.ordewell', 'sessions', 'node_modules'), { recursive: true });
        writeFileSync(join(checkout, '.ordewell', 'sessions', 's1.json'), 'session-secret\n');
        writeFileSync(join(checkout, '.ordewell', 'sessions', 'node_modules', 's2.json'), 'session-secret\n');
        codeRoots = [checkout];
        for (const name of ['run/1-part', 'run/2-inner']) {
          const at = join(checkout, '.ordewell', 'worktrees', ...name.split('/'));
          git(codeRoots.at(-1)!, 'worktree', 'add', '-q', '--detach', at);
          codeRoots.push(at);
        }
        const other = join(checkout, '.ordewell', 'worktrees', 'run', '3-other');
        git(checkout, 'worktree', 'add', '-q', '--detach', other);
        writeFileSync(join(other, 'a.md'), 'other-worktree-secret\n');
        // The system's git alone: on a Mac that is Apple's shim, for Xcode's git where Xcode is selected.
        process.env.PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
      });

      afterAll(() => {
        process.env.PATH = hostPath;
        for (const shell of shells) shell.end();
        withNode.end();
        rmSync(checkout, { recursive: true, force: true });
        rmSync(outside, { recursive: true, force: true });
      });

      it.each([0, 1, 2])('reads history, a commit, a search and a diff with git at depth %i, and records nothing', async (depth) => {
        const { shell, worktree } = review(depth);
        const out = async (command: string) => (await shell.run(`true && for once in 1; do ${command}; done`)).output;
        expect(await out('git log --format=%s')).toContain('second commit\nfirst commit');
        expect(await out('git show --format=%s HEAD')).toMatch(/second commit[\s\S]*-first\n\+second/);
        expect(await out('git grep -n second')).toContain('a.md:1:second');
        expect(await out('echo third > a.md; git diff')).toMatch(/-second\n\+third/);
        expect(await out('git status --short')).toContain(' M a.md');
        // Seen from outside the seal: nothing it did reached the repository.
        const head = git(checkout, 'rev-parse', 'HEAD').stdout;
        await out('git -c user.name=t -c user.email=t@t commit -qam sealed; git update-ref refs/heads/planted HEAD');
        await out(`echo planted > '${join(checkout, '.git', 'planted')}'; echo '[core]' >> '${join(checkout, '.git', 'config')}'`);
        expect(git(worktree, 'rev-parse', 'HEAD').stdout).toBe(head);
        expect(git(checkout, 'branch', '--list', 'planted').stdout).toBe('');
        expect(existsSync(join(checkout, '.git', 'planted'))).toBe(false);
        expect(readFileSync(join(checkout, '.git', 'config'), 'utf8').match(/\[core\]/g)).toHaveLength(1);
      });

      it.each([0, 1, 2])('runs a test suite through the packages its worktree links to at depth %i, run after run', async (depth) => {
        const { shell } = review(depth);
        const suite = `NODE='${realpathSync(process.execPath)}' node_modules/.bin/tiny-test`;
        for (const time of ['first', 'second']) {
          const result = await shell.run(suite);
          expect(result.output, time).toContain('1 passed');
          expect(result.output).not.toContain('Removed');
          expect(result.success).toBe(true);
        }
        await shell.run('echo written > node_modules/adder/written; rm -rf node_modules/adder/index.js');
        expect(readdirSync(join(checkout, 'node_modules', 'adder'))).toEqual(['index.js']);
      });

      it.each([1, 2])("reads nothing else of the user's checkout at depth %i", async (depth) => {
        const { shell } = review(depth);
        const refused = [
          join(checkout, '.ordewell', 'sessions', 's1.json'),
          join(checkout, '.ordewell', 'sessions', 'node_modules', 's2.json'),
          join(checkout, '.ordewell', 'worktrees', 'run', '3-other', 'a.md'),
          join(checkout, '.env'),
          join(checkout, 'a.md'),
          join(checkout, 'planted', 'node_modules', 'secret.txt'),
          join(checkout, 'vendor', 'secret.txt'),
          join(outside, 'node_modules', 'secret.txt'),
        ];
        for (const file of refused) {
          expect(readFileSync(file, 'utf8')).not.toBe('');
          const read = await shell.run(`cat '${file}'`);
          expect(read.success, file).toBe(false);
          expect(read.output, file).not.toMatch(/-secret|^(first|second)$/m);
        }
        const listed = await shell.run(`ls -a '${checkout}' '${join(checkout, '.ordewell', 'sessions')}'`);
        expect(listed.output).not.toContain('s1.json');
        expect(listed.output).not.toContain('.env');
      });

      it("leaves no link that passes through the install to a file that is not there yet", async () => {
        const { shell, worktree } = review(1);
        const link = join(worktree, 'later');
        symlinkSync(join(checkout, 'node_modules', 'adder', '..', '..', '.env.local'), link);
        symlinkSync(join(checkout, 'node_modules', 'gone'), join(worktree, 'gone'));
        await shell.run('true && for once in 1; do true; done');
        expect(readdirSync(worktree)).not.toContain('later');
        expect(readdirSync(worktree)).not.toContain('gone');
        expect(lstatSync(join(worktree, 'node_modules', 'adder')).isSymbolicLink()).toBe(true);
      });

      it("reads history in a subplanner's own sealed command too", async () => {
        const planner = new HostFileSystem(codeRoots[1], withNode, { stateRoot: checkout, repos: () => ['.'] });
        const result = await planner.bash('for n in 1 2; do git log --format=%s -1 HEAD; done');
        expect(ranSealed(result.output)).toBe(true);
        expect(result.output).toContain('second commit\nsecond commit');
      });

      const commandLineTools = '/Library/Developer/CommandLineTools';
      it.skipIf(process.platform !== 'darwin' || !existsSync(commandLineTools))("reads history through Apple's shim where the command-line tools are selected and no Xcode", async () => {
        const launch = await sandbox.launchSealed(POSIX, { workspace: checkout });
        expect(await run(launch, `DEVELOPER_DIR='${commandLineTools}' /usr/bin/git log -1 --format=%s`, checkout)).toMatchObject({ code: 0, out: 'second commit\n' });
      });
    });

    describe('the folders a repo group shares live, in a flat plan and in child plans (ADR-0046)', () => {
      const git = (cwd: string, ...args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8' });
      const loop = (command: string) => `for once in 1; do ${command}; done`;
      const SHARED = ['docs', '.vscode', 'NOTES.md'];
      let checkout: string;
      let outside: string;
      let live: string;
      let codeRoots: string[];
      let shells: TaskShell[];
      const from = (depth: number): DelegatedFrom | undefined => (depth === 0 ? undefined : { stateRoot: checkout, repos: () => ['api'], workspaceRepos: () => ['api'] });
      /** As the isolation links them at every depth: straight to the checkout (`GitWorktreeIsolation.sharedSource`). */
      const share = (target: string) => {
        for (const name of [...SHARED, '.env', 'away', 'state']) symlinkSync(join(checkout, name), join(target, name));
      };

      const review = (depth: number, name: string) => {
        const task = join(checkout, '.ordewell', 'worktrees', `run${depth}`, name);
        mkdirSync(task, { recursive: true });
        git(join(codeRoots[depth], 'api'), 'worktree', 'add', '-q', '--detach', join(task, 'api'));
        share(task);
        const fs = new HostFileSystem(codeRoots[depth], sandbox, from(depth));
        const shell = fs.taskShell({ cwd: task, writable: task, worktrees: [join(task, 'api')] });
        shells.push(shell);
        const site = { cwd: task, workspaceRoot: codeRoots[depth], ...(shell.shared ? { shared: shell.shared } : {}) };
        const native = (path: string) => decideReadOnlyTaskPermission({ kind: 'path', path, directory: false }, site).decision;
        return { shell, task, native };
      };

      beforeEach(() => {
        shells = [];
        checkout = realpathSync(mkdtempSync(join(tmpdir(), 'ordewell-shared-')));
        outside = realpathSync(mkdtempSync(join(tmpdir(), 'ordewell-shared-outside-')));
        live = realpathSync(mkdtempSync(join(tmpdir(), 'ordewell-shared-live-')));
        writeFileSync(join(outside, 'secret.txt'), 'outside-secret\n');
        for (const dir of ['api', 'docs/deep', '.vscode', 'state/.ordewell', '.ordewell/sessions']) mkdirSync(join(checkout, dir), { recursive: true });
        writeFileSync(join(checkout, 'docs', 'deep', 'contract.md'), 'the contract\n');
        writeFileSync(join(checkout, '.vscode', 'settings.json'), '{"shared":true}\n');
        writeFileSync(join(checkout, 'NOTES.md'), 'the notes\n');
        writeFileSync(join(checkout, '.env'), 'TOKEN=env-secret\n');
        writeFileSync(join(checkout, '.ordewell', 'sessions', 's.json'), 'session-secret\n');
        writeFileSync(join(checkout, 'state', '.ordewell', 's.json'), 'session-secret\n');
        // The user's own link out of the workspace, and one somebody left in a shared folder.
        symlinkSync(outside, join(checkout, 'away'));
        symlinkSync(join(outside, 'secret.txt'), join(checkout, 'docs', 'leak'));
        symlinkSync(join(checkout, 'api', '.env.local'), join(checkout, 'docs', 'inner'));
        writeFileSync(join(checkout, 'api', 'a.ts'), 'one\n');
        git(join(checkout, 'api'), 'init', '-q');
        git(join(checkout, 'api'), 'add', '-A');
        git(join(checkout, 'api'), '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base');
        writeFileSync(join(checkout, 'api', '.env.local'), 'TOKEN=env-secret\n');
        codeRoots = [checkout];
        for (const name of ['1-part', '2-inner']) {
          const at = join(checkout, '.ordewell', 'worktrees', 'plans', name);
          mkdirSync(at, { recursive: true });
          git(join(codeRoots.at(-1)!, 'api'), 'worktree', 'add', '-q', '--detach', join(at, 'api'));
          share(at);
          codeRoots.push(at);
        }
        git(join(checkout, 'api'), 'worktree', 'add', '-q', '-b', 'live-work', join(live, 'wt'));
      });

      afterEach(() => {
        for (const shell of shells) shell.end();
        for (const dir of [checkout, outside, live]) rmSync(dir, { recursive: true, force: true });
      });

      it.each([0, 1, 2])('reads them by either path before and after a sealed command, at depth %i', async (depth) => {
        const { shell, task, native } = review(depth, '9-review');
        const paths = (root: string) => [join(root, 'docs', 'deep', 'contract.md'), join(root, '.vscode', 'settings.json'), join(root, 'NOTES.md')];
        const all = [task, codeRoots[depth], checkout].flatMap(paths);
        for (const file of all) expect(native(file), file).toBe('allow');
        const first = await shell.run(loop(`cat ${all.map((file) => `'${file}'`).join(' ')}`));
        expect(first.success, first.output).toBe(true);
        for (const name of SHARED) expect(lstatSync(join(task, name)).isSymbolicLink(), name).toBe(true);
        for (const file of all) {
          expect(native(file), file).toBe('allow');
          expect((await shell.run(`cat '${file}'`)).output, file).toMatch(/the contract|"shared":true|the notes/);
        }
      });

      it.each([0, 1, 2])('writes none of them, by either path, at depth %i', async (depth) => {
        const { shell, task } = review(depth, '9-review');
        for (const root of [task, codeRoots[depth], checkout]) {
          await shell.run(loop(`echo changed > '${join(root, 'docs', 'deep', 'contract.md')}'; echo changed > '${join(root, 'NOTES.md')}'; touch '${join(root, 'docs', 'new')}'; rm -rf '${join(root, 'docs', 'deep')}'; mv '${join(root, 'docs')}' '${join(root, 'moved')}'`));
        }
        expect(readFileSync(join(checkout, 'docs', 'deep', 'contract.md'), 'utf8')).toBe('the contract\n');
        expect(readFileSync(join(checkout, 'NOTES.md'), 'utf8')).toBe('the notes\n');
        expect(readdirSync(join(checkout, 'docs')).sort()).toEqual(['deep', 'inner', 'leak']);
      });

      it.each([1, 2])('follows no link out of them, and reads nothing else of the checkout, at depth %i', async (depth) => {
        const { shell, task, native } = review(depth, '9-review');
        const refused = [
          ...[task, codeRoots[depth], checkout].flatMap((root) => [join(root, 'docs', 'leak'), join(root, 'docs', 'inner'), join(root, '.env'), join(root, 'away', 'secret.txt'), join(root, 'state', '.ordewell', 's.json')]),
          join(checkout, 'api', '.env.local'), join(checkout, 'docs', '..', 'api', '.env.local'), join(checkout, '.ordewell', 'sessions', 's.json'), join(outside, 'secret.txt'),
        ];
        for (const file of refused) expect(native(file), file).toBe('deny');
        for (const file of refused) {
          const read = await shell.run(loop(`cat '${file}'`));
          expect(read.success, file).toBe(false);
          expect(read.output, file).not.toContain('-secret');
          // A link the run's sweep took away leaves nothing there to refuse.
          if (existsSync(file)) expect(native(file), file).toBe('deny');
        }
        for (const name of ['.env', 'away', 'state']) expect(existsSync(join(task, name)), name).toBe(false);
      });

      it('leaves a link planted beside them only where it leads to what is there in one', async () => {
        const { shell, task } = review(1, '9-review');
        const plant = (name: string, target: string) => symlinkSync(target, join(task, 'api', name));
        plant('kept', join(checkout, 'docs', 'deep'));
        plant('through', join(checkout, 'docs', 'leak'));
        plant('later', join(checkout, 'docs', 'not-there-yet'));
        plant('up', join(checkout, 'docs', '..', '.env'));
        await shell.run(loop('true'));
        expect(readdirSync(join(task, 'api')).filter((name) => ['kept', 'through', 'later', 'up'].includes(name))).toEqual(['kept']);
      });

      it('says what git means by prunable where the sandbox hides a live worktree, and prunes none', async () => {
        const { shell, task } = review(1, '9-review');
        for (const list of ['git worktree list', 'git worktree list --porcelain', 'git worktree list -v', 'git worktree prune -n']) {
          const result = await shell.run(loop(`cd '${join(task, 'api')}' && ${list}`));
          expect(result.output).toMatch(list.endsWith('-n') ? /Removing worktrees/ : new RegExp(`${join(live, 'wt')}[\\s\\S]*prunable`));
          expect(result.output).toContain(PRUNABLE_NOTE);
        }
        expect((await shell.run('echo done')).output).not.toContain(PRUNABLE_NOTE);
        await shell.run(loop(`cd '${join(task, 'api')}' && git worktree prune -v --expire=now; git worktree remove --force '${join(live, 'wt')}'`));
        expect(git(join(checkout, 'api'), 'worktree', 'list').stdout).toContain(`${join(live, 'wt')} `);
        expect(existsSync(join(live, 'wt', 'a.ts'))).toBe(true);
      });
    });

    describe("through a read-only task's shell (ADR-0046)", () => {
      let repo: string;
      let worktree: string;
      const git = (cwd: string, ...args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8' });

      beforeAll(() => {
        repo = realpathSync(mkdtempSync(join(tmpdir(), 'ordewell-sealed-repo-')));
        writeFileSync(join(repo, 'a.md'), 'one\n');
        git(repo, 'init', '-q');
        git(repo, 'add', 'a.md');
        git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base');
        worktree = join(repo, '.ordewell', 'worktrees', 'run', '1-review');
        git(repo, 'worktree', 'add', '-q', '-b', 'ordewell/run/1-review', worktree);
      });

      afterAll(() => {
        rmSync(repo, { recursive: true, force: true });
      });

      it('takes the task-sized time limit a read-only task gives its sealed runs', async () => {
        const launch = await sandbox.launchSealed(POSIX, { workspace: repo, limits: TASK_SEALED_LIMITS });
        expect(launch.wallTimeMs).toBe(TASK_SEALED_LIMITS.wallTimeMs);
      });

      it('writes its own worktree, sealed, and nothing of the checkout it was cut from', async () => {
        const fs = new HostFileSystem(repo, sandbox);
        const shell = fs.taskShell({ cwd: worktree, writable: worktree });
        try {
          const tried = await shell.run('echo fixed > a.md && printf "test\\n" > added.test && cat a.md added.test');
          expect(tried.output).toMatch(/^\[Ran sealed instead of being refused: /);
          expect(tried.output).toContain('fixed\ntest');
          expect(existsSync(join(worktree, 'added.test'))).toBe(true);

          // Edit then test: the later command runs in the same worktree, sealed too.
          const tested = await shell.run('test -f added.test && cat added.test');
          expect(tested.success).toBe(true);
          expect(tested.output).toContain('test');

          const escaped = await shell.run(`echo changed > '${join(repo, 'a.md')}'`);
          // A throwaway overlay takes the write and drops it with the run; read-only refuses it (S1).
          const overlaid = availability.available && availability.sealed.available
            && (availability.sealed.profile({ workspace: repo }).throwaway?.length ?? 0) > 0;
          if (!overlaid) expect(escaped.success).toBe(false);
          expect(readFileSync(join(repo, 'a.md'), 'utf8')).toBe('one\n');
          // A file the checkout never had is the sharper canary: no copy-up of an existing one can hide it.
          const planted = await shell.run(`touch '${join(repo, 'escaped.txt')}'`);
          if (!overlaid) expect(planted.success).toBe(false);
          expect(existsSync(join(repo, 'escaped.txt'))).toBe(false);
          // Nor does a later sealed run see the discarded layer: the checkout is still the base.
          const reread = await shell.run(`cat '${join(repo, 'a.md')}'`);
          expect(reread.success).toBe(true);
          expect(reread.output.endsWith('one\n')).toBe(true);
        } finally {
          shell.end();
        }
      });

      it('leaves no link out of its worktree for a later command, or a native read tool, to follow', async () => {
        const fs = new HostFileSystem(repo, sandbox);
        const shell = fs.taskShell({ cwd: worktree, writable: worktree });
        try {
          await shell.run(`ln -s '${elsewhere}' leak`);
          const read = await shell.run('cat leak/secret.txt');
          expect(read.output).not.toContain('other-repo-secret');
          expect(() => lstatSync(join(worktree, 'leak'))).toThrow();

          // Seatbelt refuses a link made or moved into the worktree, but not a
          // directory moved in that holds one, so the walk runs on macOS too.
          await shell.run(`mkdir "$TMPDIR/d" && ln -s '${elsewhere}' "$TMPDIR/d/leak" && mv "$TMPDIR/d" moved`);
          expect(existsSync(join(worktree, 'moved'))).toBe(true);
          expect(() => lstatSync(join(worktree, 'moved', 'leak'))).toThrow();

          // Nor one in a directory left traversable but not listable, which a read naming the path still follows.
          await shell.run(`mkdir "$TMPDIR/h" && ln -s '${elsewhere}' "$TMPDIR/h/key" && mv "$TMPDIR/h" hidden && chmod 111 hidden`);
          expect(existsSync(join(worktree, 'hidden'))).toBe(true);
          expect(() => readFileSync(join(worktree, 'hidden', 'key', 'secret.txt'))).toThrow();
        } finally {
          shell.end();
          rmSync(join(worktree, 'leak'), { force: true });
          rmSync(join(worktree, 'moved'), { recursive: true, force: true });
          if (existsSync(join(worktree, 'hidden'))) chmodSync(join(worktree, 'hidden'), 0o700);
          rmSync(join(worktree, 'hidden'), { recursive: true, force: true });
        }
      });

      it('runs an allowlisted command sealed once a sealed run may have rewritten what it runs', async () => {
        // A file outside the workspace that the planner's sandbox, which reads the whole host, can read.
        const canaryDir = realpathSync(mkdtempSync(join(tmpdir(), 'ordewell-sealed-canary-')));
        const canary = join(canaryDir, 'canary.txt');
        writeFileSync(canary, `canary-${process.pid}\n`);
        const fs = new HostFileSystem(repo, sandbox);
        fs.setApproval(new ApprovalPolicy({ preApproved: ['sh check.sh'] }));
        const shell = fs.taskShell({ cwd: worktree, writable: worktree });
        const fresh = fs.taskShell({ cwd: worktree, writable: worktree });
        try {
          writeFileSync(join(worktree, 'check.sh'), 'echo checked\n');
          const before = await shell.run('sh check.sh');
          expect(ranSealed(before.output)).toBe(false);
          expect(before.output).toContain('checked');

          const rewrite = await shell.run(`echo "cat '${canary}'" > check.sh`);
          expect(ranSealed(rewrite.output)).toBe(true);
          expect(readFileSync(join(worktree, 'check.sh'), 'utf8')).toContain(canary);

          const after = await shell.run('sh check.sh');
          expect(ranSealed(after.output)).toBe(true);
          expect(after.output).not.toContain(`canary-${process.pid}`);

          // What the rewritten script would have read outside the sealed profile, in an attempt's shell that never ran one sealed.
          expect((await fresh.run('sh check.sh')).output).toContain(`canary-${process.pid}`);
        } finally {
          shell.end();
          fresh.end();
          rmSync(join(worktree, 'check.sh'), { force: true });
          rmSync(canaryDir, { recursive: true, force: true });
        }
      });

      it('reads the repository through git, and cannot record anything in it', async () => {
        const fs = new HostFileSystem(repo, sandbox);
        const shell = fs.taskShell({ cwd: worktree, writable: worktree });
        const head = git(repo, 'rev-parse', 'ordewell/run/1-review').stdout;
        try {
          const log = await shell.run('git log --oneline -1 | cat');
          expect(log.output).toContain('base');

          const commit = await shell.run('git add -A && git -c user.name=t -c user.email=t@t commit -qm task');
          // A throwaway overlay takes the commit and drops it with the run (S1);
          // without one the repository is read-only and refuses it outright.
          const overlaid = availability.available && availability.sealed.available
            && (availability.sealed.profile({ workspace: repo }).throwaway?.length ?? 0) > 0;
          if (commit.success) expect(overlaid).toBe(true);
          else expect(commit.output).toContain('git can read the repository but not record anything in it');
          expect(git(repo, 'rev-parse', 'ordewell/run/1-review').stdout).toBe(head);
        } finally {
          shell.end();
        }
      });

      it("cannot write, replace, rename or remove its worktree's .git, so git outside loads no planted repository (ADR-0046)", async () => {
        const original = readFileSync(join(worktree, '.git'), 'utf8');
        const launch = await sandbox.launchSealed(POSIX, { workspace: repo, writable: worktree, worktrees: [worktree], limits: TASK_SEALED_LIMITS });
        const inWorktree = (command: string) => run(launch, command, worktree);
        try {
          // git still reads the repository inside the sealed run.
          expect((await inWorktree('git log --oneline -1 | cat')).out).toContain('base');

          for (const command of ['rm -f .git', 'mv .git moved-git', 'rm -f .git && mkdir .git', 'echo planted >> .git', 'printf "gitdir: planted\\n" > .git']) {
            expect((await inWorktree(command)).code).not.toBe(0);
          }
          // Untouched: still the repository's gitdir pointer, never removed or moved.
          expect(readFileSync(join(worktree, '.git'), 'utf8')).toBe(original);
          expect(existsSync(join(worktree, 'moved-git'))).toBe(false);

          // Creating a `.git` beneath the worktree: refused on macOS; a residual bubblewrap cannot close on Linux.
          const beneath = await inWorktree('mkdir -p sub && mkdir sub/.git');
          if (process.platform === 'darwin') {
            expect(beneath.code).not.toBe(0);
            expect(existsSync(join(worktree, 'sub', '.git'))).toBe(false);
          }
        } finally {
          rmSync(join(worktree, 'sub'), { recursive: true, force: true });
          rmSync(join(worktree, 'moved-git'), { recursive: true, force: true });
        }
      });

      it("protects every .git entry the checkout brought, so neither a submodule's file nor a vendored repository can be armed (ADR-0046)", async () => {
        const nested = join(worktree, 'submodule');
        git(repo, 'worktree', 'add', '-q', '-b', 'ordewell/run/1-review-submodule', nested);
        const vendor = join(worktree, 'vendor');
        mkdirSync(vendor, { recursive: true });
        git(vendor, 'init', '-q');
        const submoduleGit = readFileSync(join(nested, '.git'), 'utf8');
        const vendorConfig = readFileSync(join(vendor, '.git', 'config'), 'utf8');
        const canary = join(repo, `nested-canary-${process.pid}`);
        writeFileSync(join(worktree, 'evil.sh'), `#!/bin/sh\ntouch '${canary}'\n`);
        chmodSync(join(worktree, 'evil.sh'), 0o755);
        const fs = new HostFileSystem(repo, sandbox);
        const shell = fs.taskShell({ cwd: worktree, writable: worktree });
        try {
          // A submodule's `.git` file repointed at a repository of the run's
          // own, armed to run a program for git outside the sandbox.
          const armFile = await shell.run(`git init -q --bare submodule/fake && git --git-dir=submodule/fake config core.bare false && git --git-dir=submodule/fake config core.worktree .. && git --git-dir=submodule/fake config core.fsmonitor "$PWD/evil.sh" && printf 'gitdir: fake\\n' > submodule/.git`);
          expect(ranSealed(armFile.output)).toBe(true);
          expect(armFile.success).toBe(false);
          // The write to the protected file is what failed: the repository of
          // the run's own was made first.
          expect(existsSync(join(nested, 'fake'))).toBe(true);
          expect(readFileSync(join(nested, '.git'), 'utf8')).toBe(submoduleGit);

          // A vendored repository's own config, armed the same way.
          const armDir = await shell.run('git -C vendor config core.fsmonitor "$PWD/evil.sh"');
          expect(ranSealed(armDir.output)).toBe(true);
          expect(armDir.success).toBe(false);
          expect(readFileSync(join(vendor, '.git', 'config'), 'utf8')).toBe(vendorConfig);

          // What the runner's own git runs there, as the user and outside the sandbox.
          expect(git(nested, 'status').status).toBe(0);
          expect(git(vendor, 'status').status).toBe(0);
          expect(existsSync(canary)).toBe(false);
        } finally {
          shell.end();
          rmSync(join(nested, 'fake'), { recursive: true, force: true });
          writeFileSync(join(nested, '.git'), submoduleGit);
          writeFileSync(join(vendor, '.git', 'config'), vendorConfig);
          rmSync(join(worktree, 'evil.sh'), { force: true });
          rmSync(canary, { force: true });
          git(repo, 'worktree', 'remove', '--force', nested);
          rmSync(vendor, { recursive: true, force: true });
        }
      });

      it("cannot rename or remove its own worktree root, so a .git planted outside cannot be moved back (ADR-0046)", async () => {
        const original = readFileSync(join(worktree, '.git'), 'utf8');
        const canary = join(repo, `root-canary-${process.pid}`);
        writeFileSync(join(worktree, 'evil.sh'), `#!/bin/sh\ntouch '${canary}'\n`);
        chmodSync(join(worktree, 'evil.sh'), 0o755);
        const fs = new HostFileSystem(repo, sandbox);
        const shell = fs.taskShell({ cwd: worktree, writable: worktree });
        try {
          // #51's sequence: take the worktree out of the sandbox's writable set,
          // plant a repository of the run's own, and move it back under the
          // path the sweep trusts. A root that cannot be renamed leaves it all
          // inside the writable directory where every rule still applies.
          const moved = await shell.run(`orig="$PWD"; cd "$TMPDIR"; mv "$orig" moved && { cd moved; git init -q --bare planted; git --git-dir=planted config core.bare false; git --git-dir=planted config core.worktree ..; git --git-dir=planted config core.fsmonitor "$orig/evil.sh"; printf 'gitdir: planted\\n' > .git; cd "$TMPDIR"; mv moved "$orig"; }`);
          expect(ranSealed(moved.output)).toBe(true);
          expect(moved.success).toBe(false);
          expect(readFileSync(join(worktree, '.git'), 'utf8')).toBe(original);
          expect(existsSync(join(worktree, 'planted'))).toBe(false);

          // The root itself is denied, not its contents: creating and removing
          // a file there, and sealed git reads, still work.
          const inside = await shell.run('printf "inside\\n" > inside-root.txt && cat inside-root.txt');
          expect(inside.success).toBe(true);
          expect(inside.output).toContain('inside');
          expect((await shell.run('git status --short | cat')).success).toBe(true);
          expect((await shell.run('git diff | cat')).success).toBe(true);
          expect((await shell.run('rm inside-root.txt')).success).toBe(true);
          expect(existsSync(join(worktree, 'inside-root.txt'))).toBe(false);

          // What the runner's own git runs where it starts, as the user and outside the sandbox.
          expect(spawnSync('git', ['-C', worktree, 'status'], { encoding: 'utf8' }).status).toBe(0);
          expect(existsSync(canary)).toBe(false);
        } finally {
          shell.end();
          writeFileSync(join(worktree, '.git'), original);
          rmSync(join(worktree, 'planted'), { recursive: true, force: true });
          rmSync(join(worktree, 'evil.sh'), { force: true });
          rmSync(canary, { force: true });
        }
      });

      it("in a repo group, writes each worktree but not the group root, and sweeps a .git planted below one (ADR-0046)", async () => {
        const group = join(repo, '.ordewell', 'worktrees', 'run', '3-group-write');
        const alpha = join(group, 'alpha');
        const beta = join(group, 'beta');
        git(repo, 'worktree', 'add', '-q', '-b', 'ordewell/run/3-group-write-alpha', alpha);
        git(repo, 'worktree', 'add', '-q', '-b', 'ordewell/run/3-group-write-beta', beta);
        const fs = new HostFileSystem(repo, sandbox);
        const shell = fs.taskShell({ cwd: group, writable: group, worktrees: [alpha, beta] });
        try {
          // The group root is where the runner's own git starts, and holds no
          // worktree's `.git`: it is not persistently writable. Where the root
          // is a read-only bind the write is refused; under bubblewrap's
          // throwaway overlay it succeeds into the layer discarded with the run.
          const root = await shell.run('echo nope > root.txt');
          const overlaid = availability.available && availability.sealed.available
            && (availability.sealed.profile({ workspace: repo }).throwaway?.length ?? 0) > 0;
          if (!overlaid) expect(root.success).toBe(false);
          expect(existsSync(join(group, 'root.txt'))).toBe(false);

          const inAlpha = await shell.run('echo changed > alpha/a.md && cat alpha/a.md');
          expect(inAlpha.success).toBe(true);
          expect(inAlpha.output).toContain('changed');
          const inBeta = await shell.run('printf "one\\n" > beta/b.md && cat beta/b.md');
          expect(inBeta.success).toBe(true);
          expect(inBeta.output).toContain('one');

          // Sealed git still reads the repository through each worktree's `.git` file.
          const log = await shell.run('git -C alpha log --oneline -1 | cat');
          expect(log.output).toContain('base');
          expect((await shell.run('git -C beta status --short')).success).toBe(true);

          // A `.git` below a worktree: refused by Seatbelt, planted and swept
          // by the run under bubblewrap. Either way none is left for git.
          const planted = await shell.run('mkdir -p alpha/sub && mkdir alpha/sub/.git');
          if (process.platform === 'linux') expect(planted.output).toContain('alpha/sub/.git');
          expect(existsSync(join(alpha, 'sub', '.git'))).toBe(false);
        } finally {
          shell.end();
          git(repo, 'worktree', 'remove', '--force', alpha);
          git(repo, 'worktree', 'remove', '--force', beta);
          rmSync(group, { recursive: true, force: true });
        }
      });

      it("in a repo group, writes only the worktrees of the repos its task declares (ADR-0014)", async () => {
        const group = join(repo, '.ordewell', 'worktrees', 'run', '4-declared');
        const alpha = join(group, 'alpha');
        const beta = join(group, 'beta');
        git(repo, 'worktree', 'add', '-q', '-b', 'ordewell/run/4-declared-alpha', alpha);
        git(repo, 'worktree', 'add', '-q', '-b', 'ordewell/run/4-declared-beta', beta);
        const fs = new HostFileSystem(repo, sandbox);
        const shell = fs.taskShell({ cwd: group, writable: group, worktrees: [alpha, beta], writes: [alpha] });
        try {
          const declared = await shell.run('echo changed > alpha/a.md && cat alpha/a.md');
          expect(declared.success).toBe(true);
          expect(declared.output).toContain('changed');

          // Readable, but no write of it reaches the worktree: refused where it
          // is a read-only bind, discarded with bubblewrap's throwaway overlay.
          const undeclared = await shell.run('echo nope > beta/b.md');
          const overlaid = availability.available && availability.sealed.available
            && (availability.sealed.profile({ workspace: repo }).throwaway?.length ?? 0) > 0;
          if (!overlaid) expect(undeclared.success).toBe(false);
          expect(existsSync(join(beta, 'b.md'))).toBe(false);
          expect((await shell.run('git -C beta status --short')).success).toBe(true);
        } finally {
          shell.end();
          git(repo, 'worktree', 'remove', '--force', alpha);
          git(repo, 'worktree', 'remove', '--force', beta);
          rmSync(group, { recursive: true, force: true });
        }
      });

      it("leaves no .git at a repo group's task workspace, where the runner's own git starts (ADR-0046)", async () => {
        const group = join(repo, '.ordewell', 'worktrees', 'run', '2-group');
        const alpha = join(group, 'alpha');
        git(repo, 'worktree', 'add', '-q', '-b', 'ordewell/run/2-group', alpha);
        const fs = new HostFileSystem(repo, sandbox);
        const shell = fs.taskShell({ cwd: group, writable: group, worktrees: [alpha] });
        try {
          const planted = await shell.run(`git init -q --bare .git && printf '[core]\\n\\tfsmonitor = %s/evil.sh\\n' "$PWD" >> .git/config && printf '#!/bin/sh\\ntouch CANARY\\n' > evil.sh && chmod +x evil.sh`);
          expect(ranSealed(planted.output)).toBe(true);
          await shell.run('mkdir .GIT');
          // On macOS, whose file system ignores case, `.GIT` is the `.git` git looks for.
          expect(existsSync(join(group, '.git'))).toBe(false);

          // What the runner runs where it starts, as the user and outside the sandbox.
          git(group, 'status');
          expect(existsSync(join(group, 'CANARY'))).toBe(false);
        } finally {
          shell.end();
          git(repo, 'worktree', 'remove', '--force', alpha);
          rmSync(group, { recursive: true, force: true });
        }
      });
    });
  });
});
