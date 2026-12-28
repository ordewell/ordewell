import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { E2eStore, childEnv, spawnInOwnGroup, type ChildPurpose } from '@ordewell/core';
import { removeDir } from '@ordewell/core/testing';
import { Phones } from '../phones';
import { startDaemon } from './linkHarness';

/** What a program with the daemon's token sends: nothing in it says who asks. */
const ASK = `
  const [url, token, on, parent] = process.argv.slice(2);
  const ask = () => fetch(url, { method: 'PUT', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify({ on: on === 'true' }) })
    .then(async (answer) => console.log(JSON.stringify({ status: answer.status, body: await answer.json() })));
  const alone = () => (Number(parent) === process.ppid ? setTimeout(alone, 20) : ask());
  alone();
`;
/** An agent's shell tool: it runs what it is given in a session of its own, as Claude Code's does, and may hand on no environment. */
const SHELL = `
  require('node:child_process').spawn(process.execPath, process.argv.slice(2), { detached: true, stdio: ['ignore', 'inherit', 'inherit'], env: process.env.HAND_ON_NOTHING ? {} : process.env });
`;
/** Leaves what it starts behind, whose parent is then the system: these tests may themselves run inside a task. */
const LEAVE = `
  require('node:child_process').spawn(process.execPath, [...process.argv.slice(2), String(process.pid)], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] }).unref();
`;
/** Another host of this computer, in a process of its own: it runs one script task and says what the task's curl was answered. */
const HOST = `
  const { readFileSync } = require('node:fs');
  const [core, cwd, script, busy, parent] = process.argv.slice(2);
  if (Number(busy)) {
    // On a busy computer the watch beside this host's task comes late.
    const childProcess = require('node:child_process');
    const { spawn } = childProcess;
    let started = 0;
    childProcess.spawn = (...args) => {
      if (started++ === 1) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(busy));
      return spawn(...args);
    };
  }
  const { ScriptRunner } = require(core);
  const run = () => new ScriptRunner().spawn({ taskId: 't1', title: 'task', cwd, script: JSON.parse(script) }).then((session) => session.onScriptExit(() => {
    const status = Number(readFileSync(cwd + '/headers', 'utf8').split(' ')[1]);
    console.log(JSON.stringify({ status, body: JSON.parse(readFileSync(cwd + '/answer', 'utf8')) }));
    process.exit(0);
  }));
  const alone = () => (Number(parent) === process.ppid ? setTimeout(alone, 20) : run());
  alone();
`;
/** Another host of this computer, which lets go of its task as `how` says and stays, as a host does, while the folder is there. */
const HOST_OF_ONE_THAT_ENDS = `
  const { existsSync, writeFileSync } = require('node:fs');
  const { spawn } = require('node:child_process');
  const [core, cwd, how, command, parent] = process.argv.slice(2);
  const { childEnv, killTree, spawnInOwnGroup } = require(core);
  const said = (what) => writeFileSync(cwd + '/' + what, '');
  const stay = () => existsSync(cwd) && setTimeout(stay, 20);
  const run = () => {
    const [file, ...args] = JSON.parse(command);
    const task = spawnInOwnGroup((detached) => spawn(file, args, { detached, stdio: 'ignore', env: childEnv('task runner', { host: process.env }) }));
    writeFileSync(cwd + '/task', String(task.pid));
    if (how !== 'stopped by a busy host') task.once('exit', () => said('ended'));
    const end = () => {
      if (!existsSync(cwd + '/end')) return setTimeout(end, 5);
      if (how === 'killed') return process.kill(task.pid, 'SIGKILL');
      // The forced stop at once, and then no turn of the event loop to collect the process in.
      killTree(task, { setTimeoutImpl: (force) => { process.kill(task.pid, 'SIGKILL'); force(); return {}; } });
      said('ended');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
    };
    if (how !== 'by itself') end();
    stay();
  };
  const alone = () => (Number(parent) === process.ppid ? setTimeout(alone, 20) : run());
  alone();
`;
/** An `lsof` that has the task ended, and its watch gone, once it found who asks. */
const LSOF_THAT_ENDS_IT = `#!/bin/sh
cd "$(dirname "$0")"
PATH="$REAL_PATH"
lsof "$@"
: > end
while [ ! -e ended ] || ps -A -ww -o args= | grep -q "^/bin/sh -c read.*TERM -- -$(cat task) "; do sleep 0.02; done
`;
/** An `lsof` that takes longer than a new program is looked at twice for. */
const SLOW_LSOF = `#!/bin/sh
PATH="$REAL_PATH"
lsof "$@"
sleep 3
`;

describe('turning remote access on or off with the daemon token', () => {
  let dir: string;
  let store: E2eStore;
  let daemon: Awaited<ReturnType<typeof startDaemon>>;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'ordewell-agent-asks-'));
    store = new E2eStore(join(dir, 'e2e'));
    writeFileSync(join(dir, 'ask.cjs'), ASK);
    writeFileSync(join(dir, 'shell.cjs'), SHELL);
    writeFileSync(join(dir, 'leave.cjs'), LEAVE);
    writeFileSync(join(dir, 'host.cjs'), HOST);
    daemon = await startDaemon();
    Object.assign(daemon.pool, { workspacesHeld: () => [] });
    daemon.listen(new Phones({ relay: undefined, store }));
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await daemon.close();
    await removeDir(dir);
  });

  const answerOf = async (child: ChildProcess) => {
    let out = '';
    child.stdout!.on('data', (chunk: Buffer) => { out += chunk.toString(); });
    await new Promise((resolve) => child.once('close', resolve));
    return JSON.parse(out) as { status: number; body: { error?: string; remote?: { on: boolean } } };
  };
  const asking = (on: boolean) => [join(dir, 'ask.cjs'), `http://127.0.0.1:${daemon.port}/api/phones/remote`, daemon.token, String(on)];
  const byAgent = (purpose: ChildPurpose, on: boolean) => answerOf(spawnInOwnGroup((detached) => spawn(process.execPath, [join(dir, 'shell.cjs'), ...asking(on)], {
    detached, stdio: ['ignore', 'pipe', 'inherit'], env: childEnv(purpose, { host: process.env }),
  })));
  const isOn = () => new Phones({ relay: undefined, store }).list().remote?.on;

  /** A program with no runner above it. Windows has no such lookup, and a parent there keeps its id. */
  const byPerson = (on: boolean) => answerOf(spawn(process.execPath, [...(process.platform === 'win32' ? [] : [join(dir, 'leave.cjs')]), ...asking(on)], {
    stdio: ['ignore', 'pipe', 'inherit'], env: childEnv('login terminal', { host: process.env }),
  }));

  it("does it for a program of the person's own", async () => {
    expect(await byPerson(true)).toMatchObject({ status: 200, body: { remote: { on: true } } });
    expect(isOn()).toBe(true);
  });

  // Windows makes no process groups, so a runner's process is not told from a person's there (ADR-0083 S4).
  it.skipIf(process.platform === 'win32').each([
    ["a task's agent", 'task runner'],
    // Its turns are its process's, the ones a person starts and the ones a wake-up does.
    ['a planner, in a wake-up turn too', 'planner'],
  ] as const)('refuses it to %s, whatever it leaves unsaid', async (_who, purpose) => {
    expect(await byAgent(purpose, true)).toEqual({ status: 403, body: { error: 'Only a person at this computer can turn remote access on or off, not a task or a planner.', code: 'refused' } });
    expect(isOn()).toBe(false);

    new Phones({ relay: undefined, store }).turnRemote(true);
    expect((await byAgent(purpose, false)).status).toBe(403);
    expect(isOn()).toBe(true);
  });

  // Another host's runner: this daemon did not start it, and its workspace is in no folder the daemon lists.
  it.skipIf(process.platform === 'win32').each([
    ['a task', 'task runner', {}],
    ['a planner', 'planner', {}],
    ['a task whose shell hands on no environment', 'task runner', { HAND_ON_NOTHING: '1' }],
  ] as const)('refuses it to %s of a host it knows nothing of', async (_who, purpose, more) => {
    const agent = spawn(process.execPath, [join(dir, 'shell.cjs'), ...asking(true)], {
      detached: true, stdio: ['ignore', 'pipe', 'inherit'], env: { ...childEnv(purpose, { host: process.env }), ...more },
    });
    expect(await answerOf(agent)).toMatchObject({ status: 403, body: { code: 'refused' } });
    expect(isOn()).toBe(false);
  });

  /** What the system's curl is answered in a script task of another host, whose watch comes `busy` ms late. */
  const byScriptTask = (busy: number, body: (curl: string[]) => object) => {
    const curl = ['/usr/bin/curl', '-s', '-X', 'PUT', '-H', `Authorization: Bearer ${daemon.token}`, '-H', 'Content-Type: application/json', '-d', '{"on":true}',
      '-D', join(dir, 'headers'), '-o', join(dir, 'answer'), `http://127.0.0.1:${daemon.port}/api/phones/remote`];
    return answerOf(spawn(process.execPath, [join(dir, 'leave.cjs'), join(dir, 'host.cjs'), createRequire(__filename).resolve('@ordewell/core'), dir, JSON.stringify({ ...body(curl), timeoutMs: 20_000 }), String(busy)], {
      stdio: ['ignore', 'pipe', 'inherit'], env: childEnv('daemon', { host: process.env }),
    }));
  };

  // macOS shows nobody the environment of its own programs, so nothing in this chain shows the marker: curl, the system's shell, the host.
  it.skipIf(process.platform === 'win32').each([
    ['a script', 0, (curl: string[]) => ({ script: curl.map((word) => `'${word}'`).join(' ') })],
    ['a command', 0, (curl: string[]) => ({ commands: [curl] })],
    ['a command in the system shell', 0, (curl: string[]) => ({ commands: [['/bin/sh', '-c', '"$@"; exit $?', 'sh', ...curl]] })],
    ['a command, on a busy computer,', 700, (curl: string[]) => ({ commands: [curl] })],
  ])("refuses it to a script task of a host it knows nothing of, whose body is %s that runs the system's curl", async (_what, busy, body) => {
    expect(await byScriptTask(busy, body)).toMatchObject({ status: 403, body: { code: 'refused' } });
    expect(isOn()).toBe(false);
  });

  // Only macOS asks lsof, and only there does the watch alone tell such a task.
  it.runIf(process.platform === 'darwin')('refuses it to such a script task when the lookup itself is slow', async () => {
    writeFileSync(join(dir, 'lsof'), SLOW_LSOF, { mode: 0o755 });
    vi.stubEnv('REAL_PATH', process.env.PATH);
    vi.stubEnv('PATH', `${dir}:${process.env.PATH}`);
    expect(await byScriptTask(700, (curl) => ({ commands: [curl] }))).toMatchObject({ status: 403, body: { code: 'refused' } });
    expect(isOn()).toBe(false);
  });

  const UNKNOWN = 'Ordewell could not tell which program asked, so remote access stays as it is. Use the desktop app or `ordewell pair` on this computer.';

  it.skipIf(process.platform === 'win32')('refuses it to whoever hung up before it was looked up', async () => {
    const body = JSON.stringify({ on: true });
    const socket = connect(daemon.port, '127.0.0.1');
    socket.on('error', () => undefined);
    socket.write(`PUT /api/phones/remote HTTP/1.1\r\nHost: 127.0.0.1:${daemon.port}\r\nAuthorization: Bearer ${daemon.token}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`, () => socket.destroy());
    await vi.waitFor(() => expect(daemon.dealtWith).toHaveLength(1));
    await daemon.dealtWith[0];
    expect(isOn()).toBe(false);
  });

  const hostOf = (how: string, command: string[]) => {
    writeFileSync(join(dir, 'ending.cjs'), HOST_OF_ONE_THAT_ENDS);
    spawn(process.execPath, [join(dir, 'leave.cjs'), join(dir, 'ending.cjs'), createRequire(__filename).resolve('@ordewell/core'), dir, how, JSON.stringify(command)], {
      stdio: ['ignore', 'ignore', 'inherit'], env: childEnv('daemon', { host: process.env }),
    });
  };

  // Only macOS asks lsof, which is where these end the task.
  it.runIf(process.platform === 'darwin').each([
    ['a task that is killed', 'killed', () => asking(true)],
    ['a task that is stopped by a busy host', 'stopped by a busy host', () => asking(true)],
    // Some agents hand a server they start only a few variables, and so no marker.
    ['a helper whose agent is killed', 'killed', () => ['-e', `require('node:child_process').spawn(process.execPath, ${JSON.stringify(asking(true))}, { detached: true, stdio: 'ignore', env: { HOME: ${JSON.stringify(dir)} } }); setInterval(() => {}, 1000)`]],
  ])('refuses it to %s during the lookup', async (_who, how, args) => {
    writeFileSync(join(dir, 'lsof'), LSOF_THAT_ENDS_IT, { mode: 0o755 });
    vi.stubEnv('REAL_PATH', process.env.PATH);
    vi.stubEnv('PATH', `${dir}:${process.env.PATH}`);
    hostOf(how, [process.execPath, ...args()]);
    await vi.waitFor(() => expect(daemon.dealtWith).toHaveLength(1));
    await daemon.dealtWith[0];
    expect(existsSync(join(dir, 'ended'))).toBe(true);
    expect(isOn()).toBe(false);
  });

  // The shell of an agent that is over has the system for its parent, and on macOS neither it nor curl shows the marker.
  it.skipIf(process.platform === 'win32')("refuses it to the system's curl that an agent's shell left behind", async () => {
    const curl = `while [ ! -e '${dir}/ended' ]; do sleep 0.02; done; /usr/bin/curl -s -X PUT -H 'Authorization: Bearer ${daemon.token}' -H 'Content-Type: application/json' -d '{"on":true}' -o '${dir}/part' http://127.0.0.1:${daemon.port}/api/phones/remote; mv '${dir}/part' '${dir}/answer'`;
    hostOf('by itself', [process.execPath, '-e', `require('node:child_process').spawn('/bin/sh', ['-c', ${JSON.stringify(curl)}], { detached: true, stdio: 'ignore' }).unref()`]);
    await vi.waitFor(() => expect(existsSync(join(dir, 'answer'))).toBe(true));
    expect(JSON.parse(readFileSync(join(dir, 'answer'), 'utf8'))).toMatchObject({ code: 'refused' });
    expect(isOn()).toBe(false);
  });

  it.skipIf(process.platform === 'win32')("refuses it, and says why, when the system does not answer who asks", async () => {
    // No lsof and no ps to be found.
    vi.stubEnv('PATH', dir);
    expect(await byPerson(true)).toEqual({ status: 403, body: { error: UNKNOWN, code: 'refused' } });
    expect(isOn()).toBe(false);
  });
});
