import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearerHeaderValue, type PairPhoneResponse, type PhonesResponse, type TypedCodeResponse } from '@ordewell/core';
import { patient, removeDir, unusedPort } from '@ordewell/core/testing';
import { daemonBuild, daemonBuildFailure } from '../../__tests__/daemonBuild';
import { TestPhone, until } from './testPhone';

/*
 * The whole way at once (ADR-0088, ADR-0090): the relay Worker of relay/ run
 * by wrangler on this machine, two built daemons sharing one home, and a phone
 * that is this file. The relay has its own lockfile outside the workspaces, so
 * a checkout that did not install it (`npm ci` in relay/) skips this. CI's
 * phone-e2e step installs it and sets ORDEWELL_REQUIRE_RELAY, where a skip
 * fails instead.
 */

const RELAY_DIR = resolve(__dirname, '../../../../../relay');
const WRANGLER = join(RELAY_DIR, 'node_modules/wrangler/bin/wrangler.js');
const installed = existsSync(WRANGLER);
if (!installed && process.env.ORDEWELL_REQUIRE_RELAY) {
  throw new Error('the relay is not installed, and ORDEWELL_REQUIRE_RELAY requires it: run npm ci in relay/');
}

const built = resolve(__dirname, '../../../.scratch', `phone-e2e-${process.pid}`);
const children: ChildProcess[] = [];

/** Runs a child until `ready` reads what it wrote; its output is what a failure shows. */
async function started(name: string, args: string[], env: NodeJS.ProcessEnv, cwd: string, ready: (output: string) => boolean): Promise<{ child: ChildProcess; output: () => string }> {
  // In a group of its own, since wrangler's runtime is a child of its own.
  const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
  children.push(child);
  let output = '';
  child.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  try {
    await until(() => ready(output) || child.exitCode !== null, name, patient(60_000));
  } catch (err) {
    throw new Error(`${(err as Error).message}\n${output}`);
  }
  if (child.exitCode !== null) throw new Error(`${name} exited with ${child.exitCode}\n${output}`);
  return { child, output: () => output };
}

async function ended(child: ChildProcess, signal: NodeJS.Signals): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  const gone = new Promise<void>((done) => { child.once('close', () => done()); });
  try {
    if (process.platform === 'win32') child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch {
    // Its group is gone already.
  }
  await gone;
}

/** What a long answer says, one event a word, 30 a second. */
const WORDS = Array.from({ length: 60 }, (_, i) => `word${i} `);

/** A planner that answers in prose, at length when asked to, and runs `npm test` first when it is asked to test. */
async function startProvider(): Promise<{ url: string; stop(): Promise<void> }> {
  const event = (delta: unknown, finish: string | null = null) =>
    `data: ${JSON.stringify({ id: 'p', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString(); });
    request.on('end', async () => {
      if (!request.url?.includes('/chat/completions')) return void response.writeHead(404).end();
      const { messages } = JSON.parse(body) as { messages: Array<{ role: string; content?: unknown }> };
      const asked = messages.map(({ role }) => role).lastIndexOf('user');
      const ran = messages.slice(asked).find(({ role }) => role === 'tool');
      const test = JSON.stringify(messages[asked]?.content ?? '').includes('run the tests');
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      if (JSON.stringify(messages[asked]?.content ?? '').includes('at length')) {
        for (const word of WORDS) {
          response.write(event({ content: word }));
          await new Promise((next) => { setTimeout(next, 33); });
        }
        response.write(event({}, 'stop'));
      } else if (test && !ran) {
        response.write(event({ tool_calls: [{ index: 0, id: 'call_1', function: { name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) } }] }));
        response.write(event({}, 'tool_calls'));
      } else {
        response.write(event({ content: ran ? `The tests ran: ${JSON.stringify(ran.content)}` : 'The project adds numbers.' }));
        response.write(event({}, 'stop'));
      }
      response.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    stop: () => new Promise((done) => { server.close(() => done()); server.closeAllConnections(); }),
  };
}

describe.skipIf(!installed)('a phone, the real relay and real daemons', () => {
  let root: string;
  let home: string;
  let workspace: string;
  let relay: string;
  /** How many connects the relay has answered, by its own log. */
  let connects: () => number;
  let provider: Awaited<ReturnType<typeof startProvider>>;
  const ports: number[] = [];
  const daemons: Array<Awaited<ReturnType<typeof started>>> = [];

  const startRelay = (name: string, ...args: string[]) => started(name, [WRANGLER, 'dev', '--port', '0', '--ip', '127.0.0.1', '--persist-to', join(root, `${name}-state`), ...args], {
    ...process.env, HOME: join(root, 'wrangler'), USERPROFILE: join(root, 'wrangler'), WRANGLER_SEND_METRICS: 'false', CI: '1',
  }, RELAY_DIR, (output) => /Ready on http:\/\/127\.0\.0\.1:\d+/.test(output));
  const addressOf = (output: string): string => `ws://127.0.0.1:${/Ready on http:\/\/127\.0\.0\.1:(\d+)/.exec(output)?.[1]}`;

  const startDaemon = async () => {
    const port = await unusedPort();
    ports.push(port);
    daemons.push(await started(`the daemon on ${port}`, [join(built, 'main.js'), '--port', String(port), '--desktop-app'], {
      HOME: home, USERPROFILE: home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ORDEWELL_DIRENV: '0', ORDEWELL_NO_VERSION_CHECK: '1', ORDEWELL_NO_MODELS_DEV: '1',
      AI_PROVIDER: 'openrouter', ORCHESTRATOR_MODEL: 'mock/tester', OPENROUTER_API_KEY: 'sk-or-test', OPENROUTER_BASE_URL: provider.url,
      ORDEWELL_RELAY_URL: relay,
    }, root, (output) => output.includes('Ordewell API server')));
  };
  /** A call from this computer to one of its daemons, as the CLI or Desktop makes it. */
  const local = async <T>(daemon: number, method: string, path: string, body?: unknown): Promise<T> => {
    const token = readFileSync(join(home, '.ordewell', `server-${ports[daemon]}.token`), 'utf8').trim();
    const response = await fetch(`http://127.0.0.1:${ports[daemon]}${path}`, {
      method, headers: { authorization: bearerHeaderValue(token), 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
    return await response.json() as T;
  };
  const linkUp = async (daemon: number) => {
    let last: PhonesResponse | undefined;
    for (const deadline = Date.now() + patient(30_000); last?.link !== 'connected'; await new Promise((done) => setTimeout(done, 100))) {
      if (Date.now() > deadline) throw new Error(`the link never came up: ${JSON.stringify(last)}`);
      last = await local<PhonesResponse>(daemon, 'GET', '/api/phones');
    }
    return last;
  };

  beforeAll(async () => {
    const build = daemonBuild();
    try {
      // To a folder of its own, inside the package for its imports to resolve:
      // main.startup.test.ts rebuilds dist/ under whoever runs from it.
      execFileSync(build.file, [...build.args, '--no-config', '--out-dir', built], { cwd: build.cwd, stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' });
    } catch (error) {
      throw daemonBuildFailure(error);
    }
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ordewell-phone-e2e-')));
    home = join(root, 'home');
    workspace = join(root, 'project');
    mkdirSync(home);
    mkdirSync(workspace);
    writeFileSync(join(workspace, 'package.json'), JSON.stringify({ name: 'adds', version: '1.0.0', scripts: { test: 'node -e "console.log(6 * 7)"' } }));
    provider = await startProvider();
    const wrangler = await startRelay('relay');
    relay = addressOf(wrangler.output());
    connects = () => wrangler.output().split('GET /v1/connect').length - 1;
    await startDaemon();
  }, patient(180_000));

  afterAll(async () => {
    await Promise.all(children.map((child) => ended(child, 'SIGKILL')));
    await provider?.stop();
    await removeDir(built);
    if (root) await removeDir(root);
  }, patient(60_000));

  it('pairs, lists sessions, follows one, answers an approval, sleeps, returns to another daemon, and is removed', async () => {
    const at = `?workspace=${encodeURIComponent(workspace)}`;
    await local(0, 'POST', `/api/plans/s1/converse/start${at}`, { goal: 'What does this project do?', workspace });
    // With no phone and no code the computer leaves the relay alone.
    expect(await local<PhonesResponse>(0, 'GET', '/api/phones')).toEqual({ relay, link: 'off', remote: { on: true, setIn: 'the environment Ordewell was started in' }, phones: [] });
    expect(connects()).toBe(0);

    // Pairs, with the code a person would type: a wrong one finds nothing, and the right one the QR code's own invite.
    const phone = new TestPhone();
    const { id, uri } = await local<PairPhoneResponse>(0, 'POST', '/api/phones/pair');
    await linkUp(0);
    const typed = await local<TypedCodeResponse>(0, 'POST', `/api/phones/pair/${id}/code`);
    expect(typed.relay).toBe(relay);
    await expect(phone.type(relay, `${typed.code.slice(1)}${typed.code[0] === '7' ? '8' : '7'}`)).rejects.toThrow('refused with 404 no-code');
    expect(await phone.type(relay, typed.code)).toBe(uri);
    await phone.pair(uri, 'Pocket');
    await phone.connect();
    const [listed] = (await local<PhonesResponse>(0, 'GET', '/api/phones')).phones;
    expect(listed.name).toBe('Pocket');

    // Lists the computer's sessions, and follows one.
    const { body } = await phone.call('GET', `/api/sessions${at}`);
    expect((body as unknown as Array<{ id: string }>).map(({ id }) => id)).toEqual(['s1']);
    const stream = phone.follow(`/ws/session/s1${at}`);
    await until(() => stream.frames.some(({ type }) => type === 'run_snapshot'), 'the snapshot');
    expect(stream.frames[0]).toEqual({ type: 'connected', sessionId: 's1' });

    // Sends a message whose turn asks before it runs a command, and allows it.
    const turn = phone.call('POST', `/api/plans/s1/converse/message${at}`, { message: 'Please run the tests.' });
    await until(() => stream.frames.some(({ type }) => type === 'approval_request'), 'the approval', patient(20_000));
    const asked = stream.frames.find(({ type }) => type === 'approval_request') as unknown as { id: string };
    expect((await phone.call('POST', `/api/approvals/s1/${encodeURIComponent(asked.id)}${at}`, { granted: true })).status).toBe(200);
    const planned = await turn;
    expect(planned.status).toBe(200);
    // What only the command itself could have said: the answer let it run.
    expect(JSON.stringify(planned.body)).toMatch(/The tests ran:.*42/);
    expect(await phone.responds()).toBe(true);

    // A reply that streams 30 events a second crosses the relay in a few frames a second, whole and with no number skipped.
    const before = { frames: stream.frames.length, relayed: 0 };
    phone.socket?.ws.on('message', () => { before.relayed += 1; });
    expect((await phone.call('POST', `/api/plans/s1/converse/message${at}`, { message: 'Tell me at length.' })).status).toBe(200);
    const replied = stream.frames.slice(before.frames);
    expect(replied.filter(({ type }) => type === 'planner_text_delta').map(({ text }) => text).join('').trim()).toBe(WORDS.join('').trim());
    const numbers = stream.frames.flatMap(({ seq, type }) => (type === 'account_limits' || typeof seq !== 'number' ? [] : [seq]));
    expect(numbers).toEqual(numbers.map((_, i) => numbers[0] + i));
    expect(before.relayed).toBeLessThan(WORDS.length / 2);

    // What only the computer's own user may do stays there.
    for (const [method, path] of [['POST', '/api/phones/pair'], ['GET', '/api/phones'], ['POST', '/api/server/shutdown']] as const) {
      expect((await phone.call(method, path)).status, path).toBe(403);
    }
    const own = encodeURIComponent(join(home, '.ordewell', 'e2e'));
    expect((await phone.call('GET', `/api/files/content?workspace=${own}&repo=.&path=identity.json`)).status).toBe(403);

    // A second daemon on the computer does not connect: it answers for the first, and reaches its sessions.
    await startDaemon();
    expect(await local<PhonesResponse>(1, 'GET', '/api/phones')).toMatchObject({ relay, link: 'connected', phones: [{ name: 'Pocket' }] });
    expect(JSON.parse(readFileSync(join(home, '.ordewell', 'e2e', 'link.json'), 'utf8'))).toMatchObject({ pid: daemons[0].child.pid });
    expect((await phone.call('GET', '/api/server')).body.port).toBe(ports[0]);
    await local(1, 'POST', `/api/plans/s2/converse/start${at}`, { goal: 'And what is it for?', workspace });
    const theirs = phone.follow(`/ws/session/s2${at}`);
    await until(() => theirs.frames.some(({ type }) => type === 'run_snapshot'), "the other daemon's snapshot");
    expect((await phone.call('POST', `/api/plans/s2/converse/message${at}`, { message: 'Say it again.' })).status).toBe(200);

    // Sleeps; meanwhile the first daemon goes, and the second takes the link. Returns to that one.
    phone.sleep();
    await ended(daemons[0].child, 'SIGTERM');
    await until(() => {
      try {
        return (JSON.parse(readFileSync(join(home, '.ordewell', 'e2e', 'link.json'), 'utf8')) as { pid: number }).pid === daemons[1].child.pid;
      } catch {
        return false;
      }
    }, 'the second daemon to take the link', patient(60_000));
    await linkUp(1);
    await phone.connect();
    expect((await phone.call('GET', '/api/server')).body.port).toBe(ports[1]);
    const read = await phone.call('GET', `/api/sessions/s1${at}`);
    expect(JSON.stringify(read.body)).toMatch(/Allowed from Pocket: npm test.*The tests ran/);
    const again = phone.follow(`/ws/session/s1${at}`);
    await until(() => again.frames.length > 0, 'the stream again');

    // Removed: cut off at once, and not let in again.
    await local(1, 'DELETE', `/api/phones/${listed.id}`);
    await until(() => phone.socket?.closed === 4003, 'the relay to close the phone');
    await expect(phone.connect()).rejects.toThrow('refused with 403');
    // Nobody is left to reach it: the computer leaves, and the relay still tells the phone it was removed.
    await expect.poll(() => local<PhonesResponse>(1, 'GET', '/api/phones')).toMatchObject({ relay, link: 'off', phones: [] });
    await expect(phone.connect()).rejects.toThrow('refused with 403');

    // Neither daemon said a word of what passed.
    const log = daemons.map(({ output }) => output()).join('\n');
    for (const secret of [typed.code, phone.invite.secret, phone.invite.pairing, phone.invite.noise, phone.invite.room, phone.key, 'Pocket', 'run the tests']) {
      expect(log).not.toContain(secret);
    }
  }, patient(180_000));

  it('leaves a relay that is stopped alone for as long as it asks, but for one try when a person makes a code', async () => {
    const stopped = await startRelay('stopped-relay', '--var', 'RELAY_STOP:on');
    relay = addressOf(stopped.output());
    connects = () => stopped.output().split('GET /v1/connect').length - 1;
    home = join(root, 'other-home');
    mkdirSync(home);
    await startDaemon();
    const daemon = daemons.length - 1;

    await local(daemon, 'POST', '/api/phones/pair');
    await expect.poll(async () => (await local<PhonesResponse>(daemon, 'GET', '/api/phones')).problem)
      .toBe('The relay is resting and asked this computer to wait 60 minutes.');
    // Without the wait it would have asked three more times by now.
    await new Promise((done) => setTimeout(done, 5_000));
    expect(connects()).toBe(1);
    await local(daemon, 'POST', '/api/phones/pair');
    await expect.poll(connects).toBe(2);
  }, patient(120_000));
});
