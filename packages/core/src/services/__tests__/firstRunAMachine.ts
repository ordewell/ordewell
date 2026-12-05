import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { threadId } from 'worker_threads';
import { delimiter, join } from 'path';
import { BUILTIN_MANIFESTS } from '../../plugins/builtin';
import { runnerCommand } from '../../plugins/types';
import { pathWithFake } from '../../testEnv';

/**
 * The agents of a first-run machine, as fake CLIs on PATH (the first-run
 * journey tests, machine A: Claude Code signed out, Codex signed in, GitHub
 * Copilot CLI older than Ordewell needs). Each fake answers `--version` and its
 * own sign-in status command the way the real CLI does, so the manifests'
 * readers (`claude auth status`, `codex login status`) judge them as they
 * would the real ones. Every other built-in agent's command answers nothing,
 * so an agent really installed on the host cannot stand in for one the
 * machine does not have.
 */

/** One installed agent: the version it prints and, where it has a status command, its sign-in. */
export interface FakeAgent {
  version: string;
  /** Read by `claude auth status` and `codex login status`; the other agents have no status command to answer. */
  signedIn?: boolean;
}

/** The agents installed, by command (`claude`, `codex`, `copilot`, `opencode`, `pi`). */
export type MachineAgents = Partial<Record<string, FakeAgent>>;

/** Machine A, as the first-time user reported it. */
export function machineA(): MachineAgents {
  return {
    claude: { version: '2.1.3 (Claude Code)', signedIn: false },
    codex: { version: 'codex-cli 0.98.0', signedIn: true },
    // Older than the 1.0.105 Copilot's ACP profile was checked against.
    copilot: { version: 'GitHub Copilot CLI 1.0.50', signedIn: undefined },
  };
}

/** Machine B's sign-ins: Claude Code signed in, Codex signed out. */
export function machineBSignIns(): MachineAgents {
  return {
    claude: { version: '2.1.3 (Claude Code)', signedIn: true },
    codex: { version: 'codex-cli 0.98.0', signedIn: false },
  };
}

export interface StagedMachine {
  /** Where the fakes are: shared by every machine this test file stages, one at a time. */
  bin: string;
  /** The PATH on which every built-in agent's command starts its fake here. */
  PATH: string;
  /**
   * Change what the agents answer from the next call on, as a login or logout
   * in another terminal does. Only an agent staged at the start can answer.
   */
  set(agents: MachineAgents): void;
  /** What the agents answer now. */
  agents(): MachineAgents;
}

const FAKE = `'use strict';
const fs = require('fs');
const path = require('path');
const [command, ...args] = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(path.join(__dirname, 'agents.json'), 'utf8'));
const agent = state[command];
const say = (text) => process.stdout.write(text + '\\n');
if (!agent) { process.stderr.write(command + ': command not found\\n'); process.exit(127); }
if (args[0] === '--version' || args[0] === 'version') { say(agent.version); process.exit(0); }
if (command === 'claude' && args[0] === 'auth' && args[1] === 'status') {
  say(JSON.stringify(agent.signedIn
    ? { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' }
    : { loggedIn: false, authMethod: 'none', apiProvider: 'firstParty' }));
  process.exit(agent.signedIn ? 0 : 1);
}
if (command === 'codex' && args[0] === 'login' && args[1] === 'status') {
  if (agent.signedIn) { say('Logged in using ChatGPT'); process.exit(0); }
  process.stderr.write('Not logged in\\n');
  process.exit(1);
}
process.stderr.write(command + ': nothing to do for ' + args.join(' ') + '\\n');
process.exit(1);
`;

/** Every built-in agent's command, so each one the machine lacks is answered by a fake that is not installed. */
function agentCommands(): string[] {
  const commands = BUILTIN_MANIFESTS.map((manifest) => runnerCommand(manifest)).filter((command): command is string => Boolean(command));
  return [...new Set(commands)];
}

/**
 * The fakes, written once for the test worker and reused by every machine it
 * stages, in every test file it runs. macOS assesses an executable the first time it runs, one at a time
 * (about a quarter of a second each, unloaded): a machine staged afresh
 * for each test paid that for every agent's shim on the detection that
 * starts its daemon, which a loaded machine stretched past the probes' limit,
 * and the default planner and the signed-out agents came out wrong.
 *
 * On POSIX every command is a link to one shim, which reads its command from
 * the name it was started under, so one file is assessed rather than one per
 * agent; Windows, which assesses none and links only with a privilege, has a
 * `.cmd` and a `.ps1` per command that start the same script (ADR-0010). An agent the machine lacks starts no Node at
 * all: its shim finds no `installed/<command>` mark and exits 127, so a probe
 * of every agent at once does not crowd out the ones that are installed.
 */
let shared: { bin: string; PATH: string } | undefined;

const SHARED_PREFIX = 'ordewell-fake-agents-';

/**
 * Remove the fakes of workers that have ended. A worker is stopped without
 * running its exit handlers, so it cannot remove its own; the next one to
 * stage a machine does, leaving those of the workers still running.
 */
function sweepEndedWorkers(): void {
  for (const entry of readdirSync(tmpdir())) {
    const pid = Number(/^ordewell-fake-agents-(\d+)-\d+$/.exec(entry)?.[1]);
    if (!pid || pid === process.pid || running(pid)) continue;
    rmSync(join(tmpdir(), entry), { recursive: true, force: true });
  }
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: alive, and someone else's.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function sharedBin(): { bin: string; PATH: string } {
  if (shared) return shared;
  // One folder per worker, which runs its files one at a time: a file run
  // earlier in this worker left the shims there, already assessed. Written
  // only where missing, since a rewritten file is assessed anew.
  const bin = join(tmpdir(), `${SHARED_PREFIX}${process.pid}-${threadId}`);
  // What the shims were written from, so a folder a crashed run left under a reused PID is written again.
  const ready = join(bin, 'ready');
  const installed = join(bin, 'installed');
  const script = join(bin, 'fake-agent.cjs');
  const shim = 'fake-agent.sh';
  const shimText = `#!/bin/sh\ncommand=\${0##*/}\n[ -f "${installed}/$command" ] || exit 127\nexec "${process.execPath}" "${script}" "$command" "$@"\n`;
  const written = JSON.stringify([FAKE, shimText, process.execPath, agentCommands()]);
  const fresh = !existsSync(ready) || readFileSync(ready, 'utf8') !== written;
  if (fresh) {
    rmSync(bin, { recursive: true, force: true });
    mkdirSync(join(bin, 'installed'), { recursive: true });
  }
  sweepEndedWorkers();
  if (fresh) {
    writeFileSync(script, FAKE);
    writeFileSync(join(bin, shim), shimText);
    chmodSync(join(bin, shim), 0o755);
  }
  let PATH = process.env.PATH ?? '';
  for (const command of agentCommands()) {
    PATH = pathWithFake(bin, command, PATH);
    if (!fresh) continue;
    const mark = join(installed, command);
    if (process.platform !== 'win32') symlinkSync(shim, join(bin, command));
    writeFileSync(join(bin, `${command}.cmd`), `@if not exist "${mark}" exit /b 127\r\n@"${process.execPath}" "${script}" ${command} %*\r\n`);
    writeFileSync(join(bin, `${command}.ps1`), `if (-not (Test-Path -LiteralPath "${mark}")) { exit 127 }\r\n& "${process.execPath}" "${script}" ${command} @args\r\nexit $LASTEXITCODE\r\n`);
  }
  if (fresh) writeFileSync(ready, written);
  // Each call put the directory first again; once is enough.
  PATH = [bin, ...PATH.split(delimiter).filter((entry) => entry && entry !== bin)].join(delimiter);
  shared = { bin, PATH };
  return shared;
}

/**
 * Stage `agents` on the fakes and return the PATH that starts them; the
 * caller puts `PATH` on the environment. Only the agents staged here answer
 * as installed, as before: `set` changes what they say, never which they are.
 * The fakes are the test file's, so one machine is staged at a time.
 */
export function stageMachine(agents: MachineAgents): StagedMachine {
  const { bin, PATH } = sharedBin();
  const installed = join(bin, 'installed');
  rmSync(installed, { recursive: true, force: true });
  mkdirSync(installed);
  for (const command of Object.keys(agents)) writeFileSync(join(installed, command), '');
  const state = join(bin, 'agents.json');
  const set = (next: MachineAgents) => writeFileSync(state, JSON.stringify(next));
  set(agents);

  return {
    bin,
    PATH,
    set,
    agents: () => JSON.parse(readFileSync(state, 'utf8')) as MachineAgents,
  };
}

/** The fresh two-file project of the report. */
export function writeTwoFileProject(workspace: string): void {
  mkdirSync(join(workspace, '.git'), { recursive: true });
  writeFileSync(join(workspace, 'hello.py'), 'print("hello")\n');
  writeFileSync(join(workspace, 'README.md'), '# hello\n\nPrints a greeting.\n');
}
