import { describe, it, expect, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import type { ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ScriptRunner, type ScriptRunnerDeps, type ScriptSpawnFn } from '../ScriptRunner';
import type { ScriptExit, StructuredEvent } from '../../interfaces/IRunner';
import { DEFAULT_SCRIPT_TIMEOUT_MS, type ScriptBody } from '../../models/ScriptTask';
import type { PlacedLaunch, RunnerLaunch, RunnerPlacement } from '../executionLease';
import { patient } from '../../testing';
import type { OwnSealedRuns, TaskShell } from '../../interfaces/IFileSystem';

/**
 * A script task's body as it really runs (ADR-0035): real processes, at a real
 * workspace root, with nothing between the body and its exit status.
 */

const node = process.execPath;
const js = (code: string, ...args: string[]): string[] => [node, '-e', code, ...args];

const workspaces: string[] = [];
afterEach(() => {
  for (const dir of workspaces.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function workspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-script-'));
  workspaces.push(dir);
  return dir;
}

async function start(body: Partial<ScriptBody> & ({ commands: string[][] } | { script: string }), opts: { env?: Record<string, string>; deps?: ScriptRunnerDeps; cwd?: string; attempt?: number; placement?: RunnerPlacement } = {}) {
  const cwd = opts.cwd ?? workspace();
  const runner = new ScriptRunner(opts.deps);
  const session = await runner.spawn({ taskId: 't1', runner: 'script', prompt: '', cwd, env: opts.env, attempt: opts.attempt, ...(opts.placement ? { placement: opts.placement } : {}), script: { timeoutMs: DEFAULT_SCRIPT_TIMEOUT_MS, ...body } as ScriptBody });
  const events: StructuredEvent[] = [];
  let output = '';
  session.onEvent((event) => events.push(event));
  session.onOutput((text) => { output += text; });
  const exit = new Promise<ScriptExit>((resolve) => session.onScriptExit(resolve));
  const exited = new Promise<number>((resolve) => session.onExit(resolve));
  return { runner, session, cwd, events, exit, exited, output: () => output };
}

const ofType = <T extends StructuredEvent['type']>(events: StructuredEvent[], type: T) =>
  events.filter((e): e is Extract<StructuredEvent, { type: T }> => e.type === type);

describe('ScriptRunner: commands', () => {
  it('runs every command in order, each as its own argument vector with no shell, and passes when each exits 0', async () => {
    const run = await start({ commands: [js("console.log('one')"), js('console.log(process.argv[1])', '$(echo injected); echo two')] });

    expect(await run.exit).toEqual({ outcome: 'passed' });
    expect(await run.exited).toBe(0);
    // The metacharacters reached the program as one word: nothing joined the vector into a shell line.
    expect(run.output()).toBe('one\n$(echo injected); echo two\n');
    expect(ofType(run.events, 'script_run').map((e) => 'argv' in e && e.argv.slice(1))).toEqual([
      ['-e', "console.log('one')"],
      ['-e', 'console.log(process.argv[1])', '$(echo injected); echo two'],
    ]);
    expect(ofType(run.events, 'script_exit').map((e) => [e.code, e.signal])).toEqual([[0, null], [0, null]]);
  });

  it('stops at the first command that fails, with its status and the end of its error output', async () => {
    const run = await start({
      commands: [
        js("console.log('ok')"),
        js("process.stderr.write('disk full\\n'); process.exit(3)"),
        js("require('fs').writeFileSync('third', 'ran')"),
      ],
    });

    const exit = await run.exit;
    expect(exit).toMatchObject({ outcome: 'failed', status: { code: 3, signal: null }, errorTail: 'disk full\n' });
    expect(exit.outcome === 'failed' && exit.command).toContain("process.exit(3)");
    expect(await run.exited).toBe(1);
    expect(ofType(run.events, 'script_run')).toHaveLength(2);
    expect(fs.existsSync(path.join(run.cwd, 'third'))).toBe(false);
  });

  it('fails a command that cannot start, saying why', async () => {
    const run = await start({ commands: [['ordewell-no-such-program-anywhere', '--version']] });

    const exit = await run.exit;
    expect(exit).toMatchObject({ outcome: 'failed', status: { code: null, signal: null } });
    // libuv's PATH search reports EACCES, not ENOENT, when any PATH entry was
    // unreadable on the way (WSL's /mnt/c directories, say): either names why.
    expect(exit.outcome === 'failed' && exit.status.error).toMatch(/\bE(NOENT|ACCES)\b/);
  });

  it('runs at the workspace root, with the workspace\'s variables over the host\'s', async () => {
    const run = await start({ commands: [js('console.log(process.cwd()); console.log(process.env.ORDEWELL_TEST_VAR)')] }, { env: { ORDEWELL_TEST_VAR: 'from the workspace' } });

    expect(await run.exit).toEqual({ outcome: 'passed' });
    expect(run.output()).toBe(`${fs.realpathSync(run.cwd)}\nfrom the workspace\n`);
  });

  it('keeps the head and the tail of a long output in its log, and all of it in its output', async () => {
    const run = await start({ commands: [js("process.stdout.write('x'.repeat(100000) + 'END')")] });

    expect(await run.exit).toEqual({ outcome: 'passed' });
    const logged = ofType(run.events, 'script_output');
    const kept = logged.map((e) => e.text).join('');
    expect(kept.length).toBeLessThan(60_000);
    expect(kept.endsWith('END')).toBe(true);
    expect(logged.at(-1)!.omittedChars).toBe(100_003 - kept.length);
    expect(run.output().length).toBe(100_003);
  });
});

describe('ScriptRunner: the whole output', () => {
  // The failure of a long command sits in the middle, which the log drops.
  const middle = "process.stdout.write('a'.repeat(50000) + 'MIDDLE_FAILURE' + 'b'.repeat(50000)); process.exitCode = 2";

  it('streams all of an attempt\'s output to its file, and names the file in the exit', async () => {
    const cwd = workspace();
    const file = path.join(cwd, 'out', '1.output.txt');
    const run = await start({ commands: [js(middle)] }, { cwd, deps: { fullOutputFile: (taskId, attempt) => { expect([taskId, attempt]).toEqual(['t1', 1]); fs.mkdirSync(path.dirname(file)); return file; } }, attempt: 1 });

    const exit = await run.exit;
    await run.exited;
    expect(exit).toMatchObject({ outcome: 'failed', fullOutput: { file, droppedChars: 0 } });
    const saved = fs.readFileSync(file, 'utf8');
    expect(saved).toBe(`${'a'.repeat(50000)}MIDDLE_FAILURE${'b'.repeat(50000)}`);
    // The log still drops the middle: only the file is whole.
    expect(ofType(run.events, 'script_output').map((e) => e.text).join('')).not.toContain('MIDDLE_FAILURE');
  });

  it('has the file complete by the time the end is handed on', async () => {
    const cwd = workspace();
    const file = path.join(cwd, '1.output.txt');
    const run = await start({ commands: [js("process.stdout.write('done\\n')")] }, { cwd, deps: { fullOutputFile: () => file }, attempt: 1 });
    let seen = '';
    run.session.onScriptExit(() => { seen = fs.readFileSync(file, 'utf8'); });

    expect(await run.exit).toMatchObject({ outcome: 'passed', fullOutput: { file } });
    expect(seen).toBe('done\n');
  });

  const MB = 1024 * 1024;

  it('keeps the first and the last 1 MB of a longer output, with a line saying how much was dropped between them', async () => {
    const cwd = workspace();
    const file = path.join(cwd, '1.output.txt');
    // 3 MB in pipe-sized chunks: the head ends inside one, the tail spans many.
    const body = `const MB = ${MB}; process.stdout.write('a'.repeat(MB - 5) + 'HEAD!'); process.stdout.write('m'.repeat(MB)); process.stdout.write('TAIL!' + 'z'.repeat(MB - 5))`;
    const run = await start({ commands: [js(body)] }, { cwd, deps: { fullOutputFile: () => file }, attempt: 1 });

    expect(await run.exit).toMatchObject({ outcome: 'passed', fullOutput: { file, droppedChars: MB } });
    const saved = fs.readFileSync(file, 'utf8');
    expect(saved).toBe(`${'a'.repeat(MB - 5)}HEAD!\n[Ordewell dropped ${MB} characters of output here, keeping its first and last ${MB} bytes]\nTAIL!${'z'.repeat(MB - 5)}`);
    // The session's own output and its log keep the bounds they always had.
    expect(run.output().length).toBe(3 * MB);
    expect(run.session.getOutput()).toBe('z'.repeat(256 * 1024));
    const logged = ofType(run.events, 'script_output');
    expect(logged.map((e) => e.text).join('')).toBe(`${'a'.repeat(32_000)}${'z'.repeat(16_000)}`);
    expect(logged.at(-1)!.omittedChars).toBe(3 * MB - 48_000);
  });

  it('keeps an output of up to 2 MB whole, with no line about dropping any', async () => {
    const cwd = workspace();
    const file = path.join(cwd, '1.output.txt');
    const body = `const MB = ${MB}; process.stdout.write('a'.repeat(MB)); process.stdout.write('MIDDLE'); process.stdout.write('z'.repeat(MB - 6))`;
    const run = await start({ commands: [js(body)] }, { cwd, deps: { fullOutputFile: () => file }, attempt: 1 });

    expect(await run.exit).toMatchObject({ outcome: 'passed', fullOutput: { file, droppedChars: 0 } });
    expect(fs.readFileSync(file, 'utf8')).toBe(`${'a'.repeat(MB)}MIDDLE${'z'.repeat(MB - 6)}`);
  });

  it('keeps whole a character that straddles the end of the head', async () => {
    const cwd = workspace();
    const file = path.join(cwd, '1.output.txt');
    const body = `const MB = ${MB}; process.stdout.write('a'.repeat(MB - 1) + String.fromCodePoint(0x1F600) + 'b'.repeat(10))`;
    const run = await start({ commands: [js(body)] }, { cwd, deps: { fullOutputFile: () => file }, attempt: 1 });

    expect(await run.exit).toMatchObject({ outcome: 'passed', fullOutput: { file, droppedChars: 0 } });
    expect(fs.readFileSync(file, 'utf8')).toBe(`${'a'.repeat(MB - 1)}\u{1F600}${'b'.repeat(10)}`);
  });

  it('keeps whole an output of exactly 2 MB with a character straddling the end of the head', async () => {
    const cwd = workspace();
    const file = path.join(cwd, '1.output.txt');
    // The emoji's four bytes do not fit in the head's last one: the tail takes back that byte, so nothing is dropped.
    const body = `const MB = ${MB}; process.stdout.write('a'.repeat(MB - 1) + String.fromCodePoint(0x1F600) + 'b'.repeat(MB - 3))`;
    const run = await start({ commands: [js(body)] }, { cwd, deps: { fullOutputFile: () => file }, attempt: 1 });

    expect(await run.exit).toMatchObject({ outcome: 'passed', fullOutput: { file, droppedChars: 0 } });
    expect(fs.readFileSync(file, 'utf8')).toBe(`${'a'.repeat(MB - 1)}\u{1F600}${'b'.repeat(MB - 3)}`);
  });

  it('never starts the tail with half of a character', async () => {
    const cwd = workspace();
    const file = path.join(cwd, '1.output.txt');
    // The last 1 MB would begin with the emoji's second half: the whole emoji is dropped instead.
    const body = `const MB = ${MB}; process.stdout.write('a'.repeat(MB)); process.stdout.write('m'.repeat(MB)); process.stdout.write(String.fromCodePoint(0x1F600) + 'z'.repeat(MB - 1))`;
    const run = await start({ commands: [js(body)] }, { cwd, deps: { fullOutputFile: () => file }, attempt: 1 });

    expect(await run.exit).toMatchObject({ outcome: 'passed', fullOutput: { file, droppedChars: MB + 2 } });
    expect(fs.readFileSync(file, 'utf8')).toBe(`${'a'.repeat(MB)}\n[Ordewell dropped ${MB + 2} characters of output here, keeping its first and last ${MB} bytes]\n${'z'.repeat(MB - 1)}`);
  });

  it('measures each end in bytes, so wide characters keep no more of the disk', async () => {
    const cwd = workspace();
    const file = path.join(cwd, '1.output.txt');
    // Each of these is one UTF-16 unit and three UTF-8 bytes: 6 MB of output.
    const body = `const MB = ${MB}; process.stdout.write('\\u4e00'.repeat(MB)); process.stdout.write('\\u4e8c'.repeat(MB))`;
    const run = await start({ commands: [js(body)] }, { cwd, deps: { fullOutputFile: () => file }, attempt: 1 });

    // A third of a megabyte of them fills each end; the tail's two spare bytes hold no whole character.
    const third = Math.floor(MB / 3);
    expect(await run.exit).toMatchObject({ outcome: 'passed', fullOutput: { file, droppedChars: 2 * MB - 2 * third } });
    const saved = fs.readFileSync(file, 'utf8');
    expect(saved).toBe(`${'一'.repeat(third)}\n[Ordewell dropped ${2 * MB - 2 * third} characters of output here, keeping its first and last ${MB} bytes]\n${'二'.repeat(third)}`);
    expect(fs.statSync(file).size).toBeLessThan(2 * MB + 200);
  });

  it('runs on without a file when it cannot be written', async () => {
    const warned = vi.spyOn(console, 'error').mockImplementation(() => {});
    const cwd = workspace();
    fs.writeFileSync(path.join(cwd, 'blocked'), '');
    const file = path.join(cwd, 'blocked', '1.output.txt');
    const run = await start({ commands: [js("console.log('still runs')")] }, { cwd, deps: { fullOutputFile: () => file }, attempt: 1 });

    expect(await run.exit).toEqual({ outcome: 'passed' });
    expect(run.output()).toBe('still runs\n');
    expect(warned).toHaveBeenCalledTimes(1);
    warned.mockRestore();
  });

  it('makes no file for an attempt with no number', async () => {
    const cwd = workspace();
    const run = await start({ commands: [js("console.log('x')")] }, { cwd, deps: { fullOutputFile: () => { throw new Error('asked'); } } });

    expect(await run.exit).toEqual({ outcome: 'passed' });
  });
});

describe('ScriptRunner: a script', () => {
  it('runs one script in the research shell and passes when it exits 0', async () => {
    const run = await start({ script: 'echo hello\necho "$ORDEWELL_TEST_VAR"' }, { env: { ORDEWELL_TEST_VAR: 'set' } });

    expect(await run.exit).toEqual({ outcome: 'passed' });
    expect(run.output()).toBe('hello\nset\n');
    expect(ofType(run.events, 'script_run')).toEqual([{ type: 'script_run', script: 'echo hello\necho "$ORDEWELL_TEST_VAR"' }]);
  });

  it('fails when the script exits otherwise, with its status and the end of its error output', async () => {
    const run = await start({ script: 'echo started\necho "no such resource group" >&2\nexit 4' });

    const exit = await run.exit;
    expect(exit).toEqual({ outcome: 'failed', status: { code: 4, signal: null }, errorTail: 'no such resource group\n' });
    expect(ofType(run.events, 'script_exit')).toEqual([expect.objectContaining({ code: 4, signal: null })]);
  });
});

describe('ScriptRunner: a script with a #! line (ADR-0035)', () => {
  // `set -o pipefail` and `[[ ]]` are bash's: the host's default `sh` (dash on Linux CI) refuses the first.
  const bashOnly = 'set -o pipefail\nwords=$(printf "a b" | cat)\n[[ $words == "a b" ]] && echo "bash says $words"\n';
  const winShell = { file: 'C:\\Git\\bin\\bash.exe', args: ['-c'], dialect: 'posix' as const, utilsDir: null };
  const cmdShell = { file: null, args: [], dialect: 'cmd' as const, utilsDir: null };

  it('runs a bash-only body with the interpreter it names, and passes', async () => {
    const script = `#!/usr/bin/env bash\n${bashOnly}`;
    const run = await start({ script });

    expect(await run.exit).toEqual({ outcome: 'passed' });
    expect(run.output()).toBe('bash says a b\n');
    // The record of what ran is the literal text, #! line included.
    expect(ofType(run.events, 'script_run')).toEqual([{ type: 'script_run', script }]);
  });

  it('hands a body with no #! line to the host shell exactly as before', async () => {
    const spawn = vi.fn<ScriptSpawnFn>(() => exitingChild());
    const run = await start({ script: 'echo hi' }, { deps: { spawn, shell: () => ({ file: null, args: [], dialect: 'posix', utilsDir: null }) } });

    expect(await run.exit).toEqual({ outcome: 'passed' });
    expect(spawn).toHaveBeenCalledWith('echo hi', [], expect.objectContaining({ shell: true }));
  });

  it('keeps the interpreter\'s own flags from the #! line', async () => {
    const run = await start({ script: '#!/bin/sh -e\nfalse\necho unreachable' });

    const exit = await run.exit;
    expect(exit).toMatchObject({ outcome: 'failed', status: { code: 1 } });
    expect(run.output()).toBe('');
  });

  it('fails, naming the interpreter, when the #! line names one that is not there', async () => {
    const run = await start({ script: '#!/usr/bin/env ordewell-no-such-interpreter\necho unreachable' });

    const exit = await run.exit;
    expect(exit).toMatchObject({ outcome: 'failed', status: { code: null, signal: null } });
    expect(exit.outcome === 'failed' && exit.status.error).toMatch(/could not find "ordewell-no-such-interpreter".*#!\/usr\/bin\/env ordewell-no-such-interpreter/);
    expect(run.output()).toBe('');
  });

  // Windows reads a rooted bash or sh as the research shell's Git Bash (ADR-0010), so this path runs there; its twin below covers Windows.
  it.skipIf(process.platform === 'win32')('fails, naming the interpreter, when an absolute #! path is not there', async () => {
    const run = await start({ script: '#!/opt/ordewell-nowhere/bash\necho unreachable' });

    const exit = await run.exit;
    expect(exit.outcome === 'failed' && exit.status.error).toMatch(/could not find "\/opt\/ordewell-nowhere\/bash"/);
  });

  it('refuses an interpreter that is no shell, saying which ones it hands a script to', async () => {
    const run = await start({ script: '#!/usr/bin/env python3\nprint(1)' });

    const exit = await run.exit;
    expect(exit.outcome === 'failed' && exit.status.error).toMatch(/"python3".*sh, bash/s);
  });

  it('runs it in the container\'s own interpreter, as written', async () => {
    const asked: RunnerLaunch[] = [];
    const lease: RunnerPlacement = {
      cwd: '/task/work/repo',
      place: async (launch) => { asked.push(launch); return { ...{ command: node, args: ['-e', ''] }, env: {}, stop: vi.fn(), ended: vi.fn() }; },
      reach: async (url) => url,
      blob: async () => undefined,
    };

    const run = await start({ script: `#!/usr/bin/env bash\n${bashOnly}` }, { placement: lease });

    await run.exit;
    expect(asked).toEqual([{ command: '/usr/bin/env', args: ['bash', '-c', `#!/usr/bin/env bash\n${bashOnly}`], env: {}, files: [] }]);
  });

  it('runs it sealed through the interpreter it names', async () => {
    const lines: string[] = [];
    const sealed = {
      run: async () => ({ success: true, output: '' }),
      end: () => {},
      hold: async <T,>(work: (runs: OwnSealedRuns) => Promise<T>) => work({
        worktrees: [fs.realpathSync(os.tmpdir())], touched: false, scratch: os.tmpdir(),
        run: async (line: string) => { lines.push(line); return { success: true, output: '', truncated: false }; },
      }),
    } as unknown as TaskShell;
    const cwd = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ordewell-sealed-'));
    workspaces.push(cwd);
    const runner = new ScriptRunner();
    const session = await runner.spawn({ taskId: 't1', runner: 'script', prompt: '', cwd, sealed, script: { script: '#!/usr/bin/env bash\necho it\'s', timeoutMs: DEFAULT_SCRIPT_TIMEOUT_MS } });
    const exit = new Promise<ScriptExit>((resolve) => session.onScriptExit(resolve));

    expect(await exit).toEqual({ outcome: 'passed' });
    expect(lines[0]).toMatch(/'\/usr\/bin\/env' 'bash' '-c' '#!\/usr\/bin\/env bash\necho it'\\''s'$/);
  });

  describe('on Windows (ADR-0010)', () => {
    it('resolves #!/usr/bin/env bash to Git Bash', async () => {
      const spawn = vi.fn<ScriptSpawnFn>(() => exitingChild());
      const script = `#!/usr/bin/env bash\n${bashOnly}`;
      const run = await start({ script }, { deps: { spawn, platform: 'win32', shell: () => winShell } });

      expect(await run.exit).toEqual({ outcome: 'passed' });
      expect(spawn).toHaveBeenCalledWith('C:\\Git\\bin\\bash.exe', ['-c', script], expect.objectContaining({ shell: false }));
    });

    it('reads #!/bin/bash and #!/bin/sh the same way', async () => {
      const spawn = vi.fn<ScriptSpawnFn>(() => exitingChild());
      for (const line of ['#!/bin/bash -e', '#!/bin/sh -e']) {
        const run = await start({ script: `${line}\ntrue` }, { deps: { spawn, platform: 'win32', shell: () => winShell } });
        await run.exit;
      }
      expect(spawn.mock.calls.map(([file, args]) => [file, args.slice(0, -1)])).toEqual([
        ['C:\\Git\\bin\\bash.exe', ['-e', '-c']],
        ['C:\\Git\\bin\\bash.exe', ['-e', '-c']],
      ]);
    });

    it('fails naming the interpreter when a drive #! path is not there', async () => {
      const spawn = vi.fn<ScriptSpawnFn>(() => exitingChild());
      const run = await start({ script: '#!C:\\nowhere\\bash.exe\ntrue' }, { deps: { spawn, platform: 'win32', shell: () => winShell, launch: { exists: () => false } } });

      const exit = await run.exit;
      expect(exit.outcome === 'failed' && exit.status.error).toMatch(/could not find "C:\\nowhere\\bash\.exe"/);
      expect(spawn).not.toHaveBeenCalled();
    });

    it('fails naming the interpreter when no Git Bash is there to be it', async () => {
      const spawn = vi.fn<ScriptSpawnFn>(() => exitingChild());
      const run = await start({ script: '#!/usr/bin/env bash\ntrue' }, { deps: { spawn, platform: 'win32', shell: () => cmdShell } });

      const exit = await run.exit;
      expect(exit.outcome === 'failed' && exit.status.error).toMatch(/could not find "bash".*Git for Windows/);
      expect(spawn).not.toHaveBeenCalled();
    });
  });
});

describe('ScriptRunner: ending early', () => {
  it('kills the process tree when the time limit runs out, and fails saying so', async () => {
    const run = await start({ commands: [js('setTimeout(() => {}, 60_000)'), js("require('fs').writeFileSync('after', '')")], timeoutMs: 300 });

    const exit = await run.exit;
    expect(exit).toMatchObject({ outcome: 'timed-out', timeoutMs: 300 });
    // Windows ends the tree with taskkill, which leaves an exit code and no signal.
    const ended = process.platform === 'win32' ? {} : { signal: 'SIGTERM' };
    expect(ofType(run.events, 'script_exit')).toEqual([expect.objectContaining({ timedOut: true, ...ended })]);
    expect(fs.existsSync(path.join(run.cwd, 'after'))).toBe(false);
  }, patient(15_000));

  it('ends the running command on Stop, runs none after it, and resolves once the session has exited', async () => {
    const run = await start({ commands: [js("console.log('up'); setTimeout(() => {}, 60_000)"), js("require('fs').writeFileSync('after', '')")] });
    await vi.waitFor(() => expect(run.output()).toBe('up\n'));

    await run.runner.stop(run.session.id);

    expect(await run.exit).toMatchObject({ outcome: 'stopped' });
    expect(await run.exited).toBe(1);
    expect(run.runner.activeCount).toBe(0);
    expect(fs.existsSync(path.join(run.cwd, 'after'))).toBe(false);
  }, patient(15_000));

  it('runs nothing at all when stopped before its first command', async () => {
    const run = await start({ commands: [js("require('fs').writeFileSync('first', '')")] });

    await run.session.stop();

    expect(await run.exit).toMatchObject({ outcome: 'stopped' });
    expect(ofType(run.events, 'script_run')).toEqual([]);
    expect(fs.existsSync(path.join(run.cwd, 'first'))).toBe(false);
  });
});

describe('ScriptRunner: placed in a lease (ADR-0059 L5)', () => {
  /** What a container would do with a step, as a process on this host: `run` is what this host launches in its place. */
  function placement(run: (asked: RunnerLaunch) => string[], env: Record<string, string> = {}) {
    const asked: RunnerLaunch[] = [];
    const stop = vi.fn();
    const ended = vi.fn();
    const place = vi.fn(async (launch: RunnerLaunch): Promise<PlacedLaunch> => {
      asked.push(launch);
      const [command, ...args] = run(launch);
      return { command, args, env, stop, ended };
    });
    return { asked, stop, ended, lease: { cwd: '/task/work/repo', place, reach: async (url: string) => url, blob: async () => undefined } satisfies RunnerPlacement };
  }

  const says = js('process.stdout.write(process.argv.slice(1).join("|"))');

  it('hands each command to the lease as it was written, with none of this host\'s variables', async () => {
    const { asked, lease } = placement(() => says);

    const run = await start({ commands: [['npm', 'test', '--', 'a b']] }, { placement: lease, env: { WORKSPACE_SECRET: 'stays here' } });

    expect(await run.exit).toEqual({ outcome: 'passed' });
    expect(asked).toEqual([{ command: 'npm', args: ['test', '--', 'a b'], env: {}, files: [] }]);
  });

  it('runs a script in the container\'s own shell, not the one this host would pick', async () => {
    const { asked, lease } = placement(() => says);

    const run = await start({ script: 'npm ci && npm test' }, { placement: lease });

    await run.exit;
    expect(asked).toEqual([{ command: 'sh', args: ['-c', 'npm ci && npm test'], env: {}, files: [] }]);
  });

  it('takes the exit status of what ran there as the evidence', async () => {
    const { lease } = placement(() => js('process.stderr.write("broke"); process.exit(3)'));

    const run = await start({ commands: [['npm', 'test']] }, { placement: lease });

    expect(await run.exit).toMatchObject({ outcome: 'failed', status: { code: 3 }, errorTail: 'broke' });
  });

  it('logs what it ran there as a step like any other', async () => {
    const { lease } = placement(() => js('console.log("in the box")'));

    const run = await start({ commands: [['npm', 'test']] }, { placement: lease });

    await run.exit;
    expect(run.output()).toContain('in the box');
    expect(ofType(run.events, 'script_run')).toEqual([expect.objectContaining({ argv: ['npm', 'test'] })]);
  });

  it('gives the client on this host what the lease hands over by name', async () => {
    const { lease } = placement(() => js('console.log(process.env.HANDED)'), { HANDED: 'by name' });

    const run = await start({ commands: [['x']] }, { placement: lease });

    await run.exit;
    expect(run.output()).toContain('by name');
  });

  it('stops at the first that fails, and says each one ended', async () => {
    const { asked, ended, lease } = placement((launch) => (launch.command === 'bad' ? js('process.exit(1)') : js('')));

    const run = await start({ commands: [['good'], ['bad'], ['never']] }, { placement: lease });

    await run.exit;
    expect(asked.map(({ command }) => command)).toEqual(['good', 'bad']);
    expect(ended).toHaveBeenCalledTimes(2);
  });

  it('ends a step where it runs when stopped: killing the client here does not reach it', async () => {
    const { stop, ended, lease } = placement(() => js('setInterval(() => {}, 1000); console.log("up")'));
    const run = await start({ commands: [['slow']] }, { placement: lease });
    await vi.waitFor(() => expect(run.output()).toContain('up'));

    await run.session.stop();

    expect(stop).toHaveBeenCalled();
    expect(ended).toHaveBeenCalledTimes(1);
    expect(await run.exit).toMatchObject({ outcome: 'stopped' });
  });

  it('ends a step where it runs at its time limit', async () => {
    const { stop, lease } = placement(() => js('setInterval(() => {}, 1000)'));

    const run = await start({ commands: [['slow']], timeoutMs: 100 }, { placement: lease });

    expect(await run.exit).toMatchObject({ outcome: 'timed-out' });
    expect(stop).toHaveBeenCalled();
  });

  it('says a step it could not place failed to start', async () => {
    const lease: RunnerPlacement = { cwd: '/task/work/repo', place: async () => { throw new Error('the container is gone'); }, reach: async (url) => url, blob: async () => undefined };

    const run = await start({ commands: [['x']] }, { placement: lease });

    expect(await run.exit).toMatchObject({ outcome: 'failed', status: { error: 'the container is gone' } });
  });
});

describe('ScriptRunner: refusals', () => {
  it('runs nothing that is not a script task', async () => {
    await expect(new ScriptRunner().spawn({ taskId: 't1', runner: 'script', prompt: 'do it', cwd: workspace() })).rejects.toThrow(/no script body/);
  });

  it('takes no messages: there is no model to read them', async () => {
    const run = await start({ commands: [js('')] });

    expect(() => run.session.sendMessage('hello')).toThrow(/runs no model/);
    await run.exit;
  });
});

/** A child that exits 0 on the next turn, as a spawned program would. */
function exitingChild(): ChildProcess {
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), pid: 4242, exitCode: null as number | null, signalCode: null, killed: false });
  setImmediate(() => {
    child.exitCode = 0;
    child.emit('exit', 0, null);
    child.emit('close', 0, null);
  });
  return child as unknown as ChildProcess;
}

describe('ScriptRunner: on Windows', () => {
  it('finds the program through the launch seam and still runs no shell (ADR-0010)', async () => {
    const spawn = vi.fn<ScriptSpawnFn>(() => exitingChild());
    const run = await start({ commands: [['gh', 'pr', 'list']] }, {
      deps: {
        spawn,
        platform: 'win32',
        resolvePath: async () => 'C:\\tools',
        launch: { exists: (candidate) => candidate === 'C:\\tools\\gh.exe', pathExt: () => '.COM;.EXE;.BAT;.CMD' },
      },
    });

    expect(await run.exit).toEqual({ outcome: 'passed' });
    expect(spawn).toHaveBeenCalledWith('C:\\tools\\gh.exe', ['pr', 'list'], expect.objectContaining({ shell: false, detached: false, cwd: run.cwd }));
  });

  // The prompt promises the shell the planner's own commands use, so without
  // Git Bash a #!-less script goes to cmd.exe, as run_command does.
  it('runs a script with no #! line through cmd.exe when Git Bash is missing', async () => {
    const cmdShell = { file: null, args: [], dialect: 'cmd' as const, utilsDir: null };
    const spawn = vi.fn<ScriptSpawnFn>(() => exitingChild());
    const run = await start({ script: 'echo hi' }, { deps: { spawn, platform: 'win32', shell: () => cmdShell } });
    await run.exit;
    expect(spawn).toHaveBeenCalledWith('echo hi', [], expect.objectContaining({ shell: true }));
  });

  // The body is its shell's one argument, and Node reports a command line past
  // 32767 characters as a bare `spawn ENAMETOOLONG` (measured on Node 22.17).
  it('fails a script too long for a command line saying so and what to do, not with the bare refusal', async () => {
    const spawn = vi.fn<ScriptSpawnFn>(() => { throw Object.assign(new Error('spawn ENAMETOOLONG'), { code: 'ENAMETOOLONG', syscall: 'spawn' }); });
    const script = `echo ${'x'.repeat(40_000)}`;
    const run = await start({ script }, { deps: { spawn, platform: 'win32', shell: () => ({ file: 'C:\\Git\\bin\\bash.exe', args: ['-c'], dialect: 'posix' as const, utilsDir: null }) } });

    const exit = await run.exit;
    expect(exit).toMatchObject({ outcome: 'failed', status: { code: null, signal: null } });
    expect(exit.outcome === 'failed' && exit.status.error).toBe(`its script is ${script.length} characters, more than one command line can carry on this system. Put the work in a script file in the repository, and run that file instead.`);
  });

  // The launch seam refuses it before any spawn, in words for a runner's line: there it is a bug, here the plan's.
  it('fails a command past Windows\' ceiling as the plan\'s, not as a bug to report', async () => {
    const spawn = vi.fn<ScriptSpawnFn>(() => exitingChild());
    const argv = ['gh', 'issue', 'create', '--body', 'x'.repeat(40_000)];
    const run = await start({ commands: [argv] }, {
      deps: { spawn, platform: 'win32', resolvePath: async () => 'C:\\tools', launch: { exists: (candidate) => candidate === 'C:\\tools\\gh.exe', pathExt: () => '.COM;.EXE;.BAT;.CMD' } },
    });

    const exit = await run.exit;
    expect(spawn).not.toHaveBeenCalled();
    expect(exit.outcome === 'failed' && exit.status.error).toMatch(/^its command is \d+ characters, more than one command line can carry on this system\. Put the work in a script file/);
    expect(exit.outcome === 'failed' && exit.status.error).not.toContain('bug');
  });
});

describe('ScriptRunner: a credential of its spawn env (ADR-0061, H1)', () => {
  /** Fake, and no rule's shape: only the session's held record can recognise it. */
  const HELD = 'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xYfake';
  const shows = (text: string) =>
    Array.from({ length: HELD.length - 7 }, (_, i) => HELD.slice(i, i + 8)).some((piece) => text.includes(piece));

  it('is hidden in its output, its log, its saved file and its error tail, though it was printed in two chunks', async () => {
    const dir = workspace();
    const run = await start({
      commands: [js([
        'const v = process.env.MISTRAL_API_KEY;',
        "process.stdout.write('key ' + v.slice(0, 10));",
        "setTimeout(() => { process.stdout.write(v.slice(10) + ' done\\n'); process.stderr.write('bad ' + v + '\\n'); process.exit(3); }, 50);",
      ].join(' '))],
    }, { env: { MISTRAL_API_KEY: HELD }, attempt: 1, deps: { fullOutputFile: () => path.join(dir, 'out.log') } });

    const exit = await run.exit;
    const logged = ofType(run.events, 'script_output').map((e) => e.text).join('');
    const saved = exit.fullOutput ? fs.readFileSync(exit.fullOutput.file, 'utf8') : '';
    expect({ output: shows(run.output()), logged: shows(logged), saved: shows(saved), tail: shows(JSON.stringify(exit)) })
      .toEqual({ output: false, logged: false, saved: false, tail: false });
    expect(run.output()).toBe('key [REDACTED secret: 36 chars] done\nbad [REDACTED secret: 36 chars]\n');
  });
});

describe('ScriptRunner: #! lines the kernel runs (review 132)', () => {
  it('runs #!/bin/sh - (the option terminator) as the kernel does', async () => {
    const run = await start({ script: '#!/bin/sh -\necho hi' });
    expect(await run.exit).toEqual({ outcome: 'passed' });
    expect(run.output()).toBe('hi\n');
  });

  it('runs #!/bin/bash -- as the kernel does', async () => {
    const run = await start({ script: '#!/bin/bash --\necho hi' });
    expect(await run.exit).toEqual({ outcome: 'passed' });
    expect(run.output()).toBe('hi\n');
  });

  it('runs #!/usr/bin/env -u NAME bash: env options that take a value are not the interpreter', async () => {
    const run = await start({ script: '#!/usr/bin/env -u ORDEWELL_UNSET bash\necho hi' });
    expect(await run.exit).toEqual({ outcome: 'passed' });
    expect(run.output()).toBe('hi\n');
  });

  it('finds a relative interpreter where the script runs, not in the daemon\'s cwd', async () => {
    const cwd = workspace();
    fs.mkdirSync(path.join(cwd, 'tools'));
    fs.symlinkSync('/bin/sh', path.join(cwd, 'tools', 'sh'));
    const run = await start({ script: '#!./tools/sh\necho hi' }, { cwd });
    expect(await run.exit).toEqual({ outcome: 'passed' });
    expect(run.output()).toBe('hi\n');
  });
});

describe('ScriptRunner: a character past U+FFFF at a cut', () => {
  const halfCharacter = /\p{Surrogate}/u;

  it('splits none between the head and the tail of its log, and counts what it left out', async () => {
    // Two writes: the head is one short of full when the first one ends, and the second must not fill it past the pair.
    const run = await start({ commands: [js("process.stdout.write('x'.repeat(31999) + '😀' + 'm'.repeat(100), () => setTimeout(() => process.stdout.write('m'.repeat(100) + '😀' + 'z'.repeat(15999)), 200))")] });

    expect(await run.exit).toEqual({ outcome: 'passed' });
    const logged = ofType(run.events, 'script_output');
    const kept = logged.map((e) => e.text).join('');
    expect(kept).not.toMatch(halfCharacter);
    expect(kept).toBe('x'.repeat(31999) + 'z'.repeat(15999));
    expect(logged.at(-1)!.omittedChars).toBe(run.output().length - kept.length);
  });

  it('splits none at the start of the output it keeps', async () => {
    const run = await start({ commands: [js("process.stdout.write('😀' + 'z'.repeat(256 * 1024 - 1))")] });

    expect(await run.exit).toEqual({ outcome: 'passed' });
    expect(run.session.getOutput()).toBe('z'.repeat(256 * 1024 - 1));
  });

  it('splits none at the start of the error tail of a failed step', async () => {
    const run = await start({ commands: [js("process.stderr.write('😀' + 'z'.repeat(3999)); process.exitCode = 1")] });

    expect(await run.exit).toMatchObject({ outcome: 'failed', errorTail: 'z'.repeat(3999) });
  });
});
