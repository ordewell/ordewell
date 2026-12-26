import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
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
  const [core, cwd, script, parent] = process.argv.slice(2);
  const { ScriptRunner } = require(core);
  const run = () => new ScriptRunner().spawn({ taskId: 't1', title: 'task', cwd, script: JSON.parse(script) }).then((session) => session.onScriptExit(() => {
    const status = Number(readFileSync(cwd + '/headers', 'utf8').split(' ')[1]);
    console.log(JSON.stringify({ status, body: JSON.parse(readFileSync(cwd + '/answer', 'utf8')) }));
    process.exit(0);
  }));
  const alone = () => (Number(parent) === process.ppid ? setTimeout(alone, 20) : run());
  alone();
`;
/** Another host of this computer, whose task asks and is over during the lookup. It says when it has let go of the task, and stays, as a host does, while the folder is there. */
const HOST_OF_ONE_THAT_ENDS = `
  const { existsSync, writeFileSync } = require('node:fs');
  const { spawn } = require('node:child_process');
  const [core, cwd, ask, parent] = process.argv.slice(2);
  const { childEnv, spawnInOwnGroup } = require(core);
  const stay = () => existsSync(cwd) && setTimeout(stay, 20);
  const run = () => {
    const task = spawnInOwnGroup((detached) => spawn(process.execPath, JSON.parse(ask), { detached, stdio: 'ignore', env: childEnv('task runner', { host: process.env }) }));
    task.once('exit', () => writeFileSync(cwd + '/ended', ''));
    writeFileSync(cwd + '/task', String(task.pid));
    stay();
  };
  const alone = () => (Number(parent) === process.ppid ? setTimeout(alone, 20) : run());
  alone();
`;
/** A `ps` that ends the task once its ancestry was read, before the runners of this computer are. */
const PS_THAT_ENDS_IT = `#!/bin/sh
cd "$(dirname "$0")"
case "$*" in *uid=*) kill -9 "$(cat task)"; while [ ! -e ended ]; do sleep 0.02; done;; esac
PATH="$REAL_PATH" exec ps "$@"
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

  // macOS shows nobody the environment of its own programs, so nothing in this chain shows the marker: curl, the system's shell, the host.
  it.skipIf(process.platform === 'win32').each([
    ['a script', (curl: string[]) => ({ script: curl.map((word) => `'${word}'`).join(' ') })],
    ['a command', (curl: string[]) => ({ commands: [curl] })],
    ['a command in the system shell', (curl: string[]) => ({ commands: [['/bin/sh', '-c', '"$@"; exit $?', 'sh', ...curl]] })],
  ])("refuses it to a script task of a host it knows nothing of, whose body is %s that runs the system's curl", async (_what, body) => {
    const curl = ['/usr/bin/curl', '-s', '-X', 'PUT', '-H', `Authorization: Bearer ${daemon.token}`, '-H', 'Content-Type: application/json', '-d', '{"on":true}',
      '-D', join(dir, 'headers'), '-o', join(dir, 'answer'), `http://127.0.0.1:${daemon.port}/api/phones/remote`];
    const host = spawn(process.execPath, [join(dir, 'leave.cjs'), join(dir, 'host.cjs'), createRequire(__filename).resolve('@ordewell/core'), dir, JSON.stringify({ ...body(curl), timeoutMs: 20_000 })], {
      stdio: ['ignore', 'pipe', 'inherit'], env: childEnv('daemon', { host: process.env }),
    });
    expect(await answerOf(host)).toMatchObject({ status: 403, body: { code: 'refused' } });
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

  it.skipIf(process.platform === 'win32')('refuses it to a task that is over before the lookup is', async () => {
    writeFileSync(join(dir, 'ending.cjs'), HOST_OF_ONE_THAT_ENDS);
    writeFileSync(join(dir, 'ps'), PS_THAT_ENDS_IT, { mode: 0o755 });
    vi.stubEnv('REAL_PATH', process.env.PATH);
    vi.stubEnv('PATH', `${dir}:${process.env.PATH}`);
    spawn(process.execPath, [join(dir, 'leave.cjs'), join(dir, 'ending.cjs'), createRequire(__filename).resolve('@ordewell/core'), dir, JSON.stringify(asking(true))], {
      stdio: ['ignore', 'pipe', 'inherit'], env: childEnv('daemon', { host: process.env }),
    });
    await vi.waitFor(() => expect(daemon.dealtWith).toHaveLength(1));
    await daemon.dealtWith[0];
    expect(existsSync(join(dir, 'ended'))).toBe(true);
    expect(isOn()).toBe(false);
  });

  it.skipIf(process.platform === 'win32')("refuses it, and says why, when the system does not answer who asks", async () => {
    // No lsof and no ps to be found.
    vi.stubEnv('PATH', dir);
    expect(await byPerson(true)).toEqual({ status: 403, body: { error: UNKNOWN, code: 'refused' } });
    expect(isOn()).toBe(false);
  });
});
