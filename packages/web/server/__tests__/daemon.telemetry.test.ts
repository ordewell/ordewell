import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi, type TestContext } from 'vitest';
import { defaultTelemetrySettings, type TelemetrySettings, type TelemetryTestResponse } from '@ordewell/core';
import { patient, removeDir, unusedPort } from '@ordewell/core/testing';
import { daemonBuild, daemonBuildFailure } from './daemonBuild';

/*
 * The telemetry export in a real daemon that no client is connected to: what
 * another process saves takes effect, and no receiver holds up its end.
 */

let built = '';
// Its own copy of the bundle: `main.startup.test.ts` rebuilds the package's while this runs.
beforeAll(() => {
  built = mkdtempSync(join(tmpdir(), 'ordewell-telemetry-build-'));
  const build = daemonBuild();
  try {
    execFileSync(build.file, [...build.args, '--out-dir', built], { cwd: build.cwd, stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' });
  } catch (error) {
    throw daemonBuildFailure(error);
  }
}, patient(60_000));
afterAll(() => removeDir(built));

type OnTestFinished = TestContext['onTestFinished'];

async function receiver(onTestFinished: OnTestFinished, respond: (res: ServerResponse) => void) {
  const bodies: string[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => { body += chunk.toString('latin1'); });
    req.on('end', () => { bodies.push(body); respond(res); });
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(() => { server.close(); server.closeAllConnections(); });
  const settings = (): TelemetrySettings => {
    const on = defaultTelemetrySettings();
    on.enabled = on.traces.enabled = true;
    on.shared.port = (server.address() as AddressInfo).port;
    return on;
  };
  return { bodies, settings };
}

async function daemon(onTestFinished: OnTestFinished) {
  const home = mkdtempSync(join(tmpdir(), 'ordewell-telemetry-daemon-'));
  const data = join(home, '.ordewell');
  mkdirSync(data);
  const port = await unusedPort();
  const webRoot = resolve(__dirname, '../..');
  const child = spawn(process.execPath, [join(built, 'main.js'), '--port', String(port), '--pid-file', join(data, 'pid'), '--desktop-app'], {
    // The bundle sits outside the package, so what it leaves external is named here.
    env: { HOME: home, USERPROFILE: home, PATH: '', AI_PROVIDER: 'codex', NODE_PATH: [join(webRoot, 'node_modules'), resolve(webRoot, '../../node_modules')].join(delimiter) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let said = '';
  child.stderr.on('data', (chunk: Buffer) => { said += chunk.toString(); });
  const closed = once(child, 'close');
  onTestFinished(async () => { child.kill('SIGKILL'); await closed; await removeDir(home); });
  await vi.waitFor(() => { if (!said.includes('API server')) throw new Error(`not listening: ${said}`); }, { timeout: patient(20_000) });
  const token = readFileSync(join(data, `server-${port}.token`), 'utf8').trim();
  const call = async <T>(method: 'GET' | 'POST', path: string): Promise<T> => {
    const res = await fetch(`http://127.0.0.1:${port}/api/${path}`, {
      method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: '{}' } : {}),
    });
    return await res.json() as T;
  };
  return {
    closed,
    call,
    test: async () => (await call<TelemetryTestResponse>('POST', 'settings/telemetry/test')).results,
    /** As another process saves it: swapped in. */
    save: (telemetry: TelemetrySettings) => {
      writeFileSync(join(data, 'other'), JSON.stringify({ telemetry }));
      renameSync(join(data, 'other'), join(data, 'settings.json'));
    },
  };
}

describe('telemetry in a daemon with no client', () => {
  it('starts and stops as another process saves it, each daemon as an instance of its own', { timeout: patient(60_000) }, async ({ onTestFinished }) => {
    const { bodies, settings } = await receiver(onTestFinished, (res) => res.end());
    const [one, two] = await Promise.all([daemon(onTestFinished), daemon(onTestFinished)]);
    expect(await one.test()).toEqual({});

    one.save(settings());
    two.save(settings());
    await vi.waitFor(async () => expect(await Promise.all([one.test(), two.test()])).toEqual([{ traces: { status: 200 } }, { traces: { status: 200 } }]));
    const instances = bodies.map((body) => /service\.instance\.id[^0-9a-f]*([0-9a-f-]{36})/.exec(body)?.[1]);
    expect(instances).not.toContain(undefined);
    expect(new Set(instances).size).toBe(2);

    one.save({ ...settings(), enabled: false });
    await vi.waitFor(async () => expect(await one.test()).toEqual({}));
  });

  it('ends in time with a receiver that takes a request and never answers', { timeout: patient(60_000) }, async ({ onTestFinished }) => {
    const { bodies, settings } = await receiver(onTestFinished, () => {});
    const { save, test, call, closed } = await daemon(onTestFinished);
    save(settings());
    await vi.waitFor(() => { void test().catch(() => undefined); expect(bodies.length).toBeGreaterThan(0); });

    const at = performance.now();
    await call('POST', 'server/shutdown');
    await closed;
    // The TUI kills a daemon of its own after three seconds.
    expect(performance.now() - at).toBeLessThan(patient(3_000));
  });
});
