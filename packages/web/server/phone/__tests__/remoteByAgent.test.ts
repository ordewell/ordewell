import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { E2eStore, childEnv, spawnInOwnGroup, type ChildPurpose } from '@ordewell/core';
import { removeDir } from '@ordewell/core/testing';
import { Phones } from '../phones';
import { startDaemon } from './linkHarness';

/** What a program with the daemon's token sends: nothing in it says who asks. */
const ASK = `
  const [url, token, on] = process.argv.slice(2);
  fetch(url, { method: 'PUT', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify({ on: on === 'true' }) })
    .then(async (answer) => console.log(JSON.stringify({ status: answer.status, body: await answer.json() })));
`;
/** An agent's shell tool: it runs what it is given in a session of its own, as Claude Code's does. */
const SHELL = `
  require('node:child_process').spawn(process.execPath, process.argv.slice(2), { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });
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
    daemon = await startDaemon();
    Object.assign(daemon.pool, { workspacesHeld: () => [] });
    daemon.listen(new Phones({ relay: undefined, store }));
  });
  afterEach(async () => {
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

  it("does it for a program of the person's own", async () => {
    const child = spawn(process.execPath, asking(true), { stdio: ['ignore', 'pipe', 'inherit'] });
    expect(await answerOf(child)).toMatchObject({ status: 200, body: { remote: { on: true } } });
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
});
