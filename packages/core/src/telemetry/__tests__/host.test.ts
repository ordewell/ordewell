import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { homeEnv, setEnv } from '../../testing';
import { closeSessions, fakeFs, makeSession } from '../../services/__tests__/sessionTestKit';
import { ScriptRunner } from '../../services/ScriptRunner';
import { SettingsService } from '../../services/SettingsService';
import { observe } from '..';
import { defaultTelemetrySettings, TelemetryInputError, type TelemetrySettings } from '../contract';
import { TelemetryHost } from '../host';
import { savedTelemetryValues, telemetryKeysFile } from '../keys';
import { receiver } from './receiver';

const KEY = 'otlp-secret-key-1234567890';
const kit = receiver();
let dir: string;
let file: string;
let restoreEnv: () => void;
let hosts: TelemetryHost[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ordewell-telemetry-host-'));
  file = join(dir, 'home', '.ordewell', 'settings.json');
  restoreEnv = setEnv({ ...homeEnv(join(dir, 'home')), ORDEWELL_SETTINGS_PATH: undefined });
  hosts = [];
});
afterEach(async () => {
  await Promise.all(hosts.map(host => host.shutdown()));
  restoreEnv();
  rmSync(dir, { recursive: true, force: true });
});

function host(onChange?: () => void): TelemetryHost {
  const made = new TelemetryHost({ settings: new SettingsService(), onChange });
  hosts.push(made);
  return made;
}
const bearer = (): TelemetrySettings => {
  const settings = kit.settings(['traces']);
  settings.shared.auth = 'bearer';
  return settings;
};
/** A whole session, whose trace is then complete. */
const session = (id: string) => {
  observe(id, { type: 'planner_turn_started', turnId: 't1', prompt: 'x' });
  observe(id, { type: 'planner_turn_ended', turnId: 't1', outcome: 'message' });
};

describe('telemetry settings', () => {
  it('are off until saved, then read by any process of the machine', () => {
    expect(host().read().settings).toEqual(defaultTelemetrySettings());
    const settings = kit.settings(['logs'], ['prompts']);
    host().update({ settings });
    expect(new SettingsService().getTelemetry()).toEqual(settings);
  });

  it.each([
    ['a value of another kind', 'on'],
    ['a destination that is not a port', { ...defaultTelemetrySettings(), enabled: true, shared: { ...defaultTelemetrySettings().shared, port: 'evil.example' } }],
    ['a field this build does not know', { ...defaultTelemetrySettings(), enabled: true, endpoint: 'http://evil.example' }],
  ])('read as off for %s, which a save of another setting keeps', (_, telemetry) => {
    mkdirSync(join(dir, 'home', '.ordewell'), { recursive: true });
    writeFileSync(file, JSON.stringify({ telemetry }));
    const started = host();
    started.start();
    expect(started.read().settings).toEqual(defaultTelemetrySettings());
    new SettingsService().setAutonomousMode(true);
    expect(JSON.parse(readFileSync(file, 'utf8')).telemetry).toEqual(telemetry);
  });

  it('refuse an invalid write, saving nothing of it, its keys included', () => {
    const started = host();
    const settings = { ...bearer(), shared: { ...bearer().shared, port: 0 } };
    expect(() => started.update({ settings, secrets: { shared: { token: KEY } } })).toThrow(TelemetryInputError);
    expect(() => started.update({ settings: bearer(), secrets: { shared: { token: KEY + '\n' } } })).toThrow(TelemetryInputError);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(telemetryKeysFile())).toBe(false);
  });
});

describe('telemetry keys', () => {
  it('go to a file of their own that only the user can read, and are told of by name alone', async () => {
    const started = host();
    started.start();
    const answer = started.update({ settings: bearer(), secrets: { shared: { token: KEY }, traces: { headers: { 'x-api-key': KEY + '-2' } } } });
    expect(answer.saved).toEqual({ shared: { token: true }, traces: { headers: { 'x-api-key': true } } });
    expect(JSON.stringify([answer, started.read(), await started.test()])).not.toContain(KEY);
    expect(readFileSync(file, 'utf8')).not.toContain(KEY);
    expect(readFileSync(telemetryKeysFile(), 'utf8')).toContain(KEY);
    if (process.platform !== 'win32') expect(statSync(telemetryKeysFile()).mode & 0o777).toBe(0o600);
    expect(kit.requests[0].headers.authorization).toBe('Bearer ' + KEY);
  });

  it('stay out of this environment and of a child it starts', () => {
    host().update({ settings: bearer(), secrets: { shared: { token: KEY } } });
    expect(JSON.stringify(process.env)).not.toContain(KEY);
    expect(spawnSync(process.execPath, ['-p', 'JSON.stringify(process.env)'], { encoding: 'utf8' }).stdout).not.toContain(KEY);
  });

  it('are kept by a write that does not name them, and removed by null', () => {
    const started = host();
    started.update({ settings: bearer(), secrets: { shared: { token: KEY }, logs: { token: KEY } } });
    expect(started.update({ settings: bearer() }).saved).toEqual({ shared: { token: true }, logs: { token: true } });
    expect(started.update({ settings: bearer(), secrets: { shared: { token: null } } }).saved).toEqual({ logs: { token: true } });
    expect(readFileSync(telemetryKeysFile(), 'utf8')).not.toContain('shared');
  });

  it('read as none from a damaged file, of which nothing is logged', () => {
    const logged = (['log', 'warn', 'error'] as const).map(level => vi.spyOn(console, level).mockImplementation(() => {}));
    mkdirSync(join(dir, 'home', '.ordewell'), { recursive: true });
    writeFileSync(telemetryKeysFile(), `{"shared":{"token":"${KEY}"`);
    const started = host();
    started.start();
    expect(started.read().saved).toEqual({});
    expect(started.update({ settings: bearer(), secrets: { shared: { token: KEY } } }).saved).toEqual({ shared: { token: true } });
    for (const spy of logged) {
      expect(JSON.stringify(spy.mock.calls)).not.toContain(KEY);
      spy.mockRestore();
    }
  });

  // Root reads any file, and Windows has no such mode.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('are not written over when they cannot be read', () => {
    const started = host();
    started.update({ settings: bearer(), secrets: { shared: { token: KEY } } });
    chmodSync(telemetryKeysFile(), 0o000);
    expect(() => started.update({ settings: bearer(), secrets: { logs: { token: 'other' } } })).toThrow(/EACCES/);
    chmodSync(telemetryKeysFile(), 0o600);
    expect(readFileSync(telemetryKeysFile(), 'utf8')).toContain(KEY);
  });

  it('are listed for masking as they are sent, and no longer once removed', () => {
    expect(savedTelemetryValues()).toEqual([]);
    const started = host();
    started.update({ settings: bearer(), secrets: { shared: { token: KEY, user: 'me', password: 'pass-word-1' }, logs: { headers: { 'x-key': 'header-value' } } } });
    expect(savedTelemetryValues()).toEqual([KEY, 'pass-word-1', Buffer.from('me:pass-word-1').toString('base64'), 'header-value']);
    started.update({ settings: bearer(), secrets: { shared: { token: null, user: null, password: null }, logs: { headers: { 'x-key': null } } } });
    expect(savedTelemetryValues()).toEqual([]);
  });

  it('are among the secrets a planner may send nowhere, from the moment they are saved', async () => {
    let held = (): Iterable<string> => [];
    makeSession({ fsAdapter: { ...fakeFs(), setOutboundSecrets: secrets => { held = secrets; } } });
    host().update({ settings: bearer(), secrets: { shared: { token: KEY } } });
    expect([...held()]).toContain(KEY);
    await closeSessions();
  });

  it('are hidden in the output of a task that reads the file', async () => {
    host().update({ settings: bearer(), secrets: { shared: { token: KEY } } });
    const run = await new ScriptRunner().spawn({
      taskId: 't1', runner: 'script', prompt: '', cwd: dir,
      script: { timeoutMs: 30_000, commands: [[process.execPath, '-e', "process.stdout.write(require('fs').readFileSync(process.argv[1], 'utf8'))", telemetryKeysFile()]] },
    });
    let output = '';
    run.onOutput(text => { output += text; });
    await new Promise(done => run.onExit(done));
    expect(output).toContain('"token":');
    expect(output).not.toContain(KEY);
  });
});

describe('a change', () => {
  it('applies at once, on and off', async () => {
    const changed = vi.fn();
    const started = host(changed);
    started.start();
    session('before');
    started.update({ settings: kit.settings(['traces']) });
    session('on');
    await vi.waitFor(() => expect(kit.paths()).toEqual(['/v1/traces']));
    started.update({ settings: { ...kit.settings(['traces']), enabled: false } });
    session('off');
    expect(await started.test()).toEqual({});
    await new Promise(done => setTimeout(done, 700));
    expect(kit.requests).toHaveLength(1);
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it('that another process saves applies here, settings and keys alike', async () => {
    const changed = vi.fn();
    const started = host(changed);
    started.start();
    // Written as another process does: beside the file, then swapped in.
    const elsewhere = (path: string, content: unknown) => {
      writeFileSync(path + '.other', JSON.stringify(content));
      renameSync(path + '.other', path);
    };
    elsewhere(file, { telemetry: bearer() });
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    elsewhere(telemetryKeysFile(), { shared: { token: KEY } });
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(2));
    session('one');
    await vi.waitFor(() => expect(kit.requests.map(r => r.headers.authorization)).toEqual(['Bearer ' + KEY]));
    elsewhere(file, {});
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(3));
    expect(await started.test()).toEqual({});
  });
});

describe('a test send', () => {
  it('goes to the signals asked for that are on, with a made-up record, and shows in the status', async () => {
    const started = host();
    started.start();
    started.update({ settings: kit.settings(['traces', 'logs']) });
    expect(await started.test(['logs', 'metrics'])).toEqual({ logs: { status: 200 } });
    expect(kit.rows('logs')).toHaveLength(1);
    expect(kit.sent()).toContain('ordewell.test');
    expect(started.read().status.logs.lastSuccess).toBeGreaterThan(0);
    expect(await started.test()).toEqual({ traces: { status: 200 }, logs: { status: 200 } });
  });
});

describe('shutdown', () => {
  it('sends what is left, once however often it is asked, and nothing turns it on again', async () => {
    const started = host();
    started.start();
    started.update({ settings: kit.settings(['traces']) });
    session('last');
    await Promise.all([started.shutdown(), started.shutdown()]);
    expect(kit.requests).toHaveLength(1);
    started.update({ settings: kit.settings(['traces', 'logs']) });
    expect(await started.test()).toEqual({});
  });

  it('is over in time with a receiver that never answers', async () => {
    kit.respond = () => {};
    const started = host();
    started.start();
    started.update({ settings: kit.settings() });
    session('stuck');
    const at = performance.now();
    await started.shutdown();
    expect(performance.now() - at).toBeLessThan(3_000);
  });
});
