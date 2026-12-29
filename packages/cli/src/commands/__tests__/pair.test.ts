import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DaemonRefusal, globalEnvFile, type PairPhoneResponse, type PairedPhoneEntry, type PhonesResponse, type TypedCodeResponse } from '@ordewell/core';
import type { ApiClient } from '../../apiClient';
import { handlePair, type PairDeps } from '../pair';

const NOON = Date.parse('2026-12-23T12:00:00.000Z');
const CODE = 'i'.repeat(22);
const URI = `ordewell://pair?v=1&relay=wss%3A%2F%2Frelay.example&room=${'r'.repeat(43)}&noise=${'n'.repeat(43)}&id=${CODE}&secret=${'s'.repeat(43)}&exp=${NOON / 1000 + 300}`;
const OLD: PairedPhoneEntry = { id: 'AAAAAAAAAAAAAAAAAAAAAA', name: 'Old iPhone', pairedAt: '2026-12-01T10:00:00.000Z', lastSeen: '2026-12-02T10:00:00.000Z' };
const NEW: PairedPhoneEntry = { id: 'BBBBBBBBBBBBBBBBBBBBBB', name: "Ada's iPhone", pairedAt: '2026-12-23T12:00:05.000Z' };

/** A daemon and the time that passes while the command waits: `answers` is what its list says from each second on. */
function world(answers: Record<number, Partial<PhonesResponse>>) {
  let elapsed = 0;
  const removed: string[] = [];
  const api = {
    listPhones: vi.fn(async (): Promise<PhonesResponse> => {
      const base: PhonesResponse = { relay: 'wss://relay.example', link: 'connected', phones: [] };
      return Object.entries(answers).reduce((said, [from, change]) => (Number(from) * 1000 <= elapsed ? { ...said, ...change } : said), base);
    }),
    pairPhone: vi.fn(async (): Promise<PairPhoneResponse> => ({ id: CODE, uri: URI, expires: NOON / 1000 + 300, link: 'connected' })),
    typedCode: vi.fn(async (_id: string): Promise<TypedCodeResponse> => ({ code: 'K7QF9MXT3RDW', relay: 'relay.example/mine' })),
    endInvite: vi.fn(async (_id: string) => ({ ended: true })),
    removePhone: vi.fn(async (id: string) => { removed.push(id); return { ok: true as const }; }),
    turnRemoteAccess: vi.fn(async (on: boolean): Promise<PhonesResponse> => {
      answers[elapsed / 1000] = { relay: on ? 'wss://relay.ordewell.ai' : null, remote: { on } };
      return api.listPhones();
    }),
  };
  const deps: PairDeps = {
    sleep: async (ms) => { elapsed += ms; },
    now: () => NOON + elapsed,
    terminal: () => ({ columns: 100, rows: 60 }),
    interactive: true,
    insideRun: false,
    ask: async (question) => { throw new Error(`asked: ${question}`); },
  };
  const run = (args: string[] = [], more: PairDeps = {}) => handlePair(args, api as unknown as ApiClient, { ...deps, ...more });
  /** Ctrl+C at a second of the wait. */
  const stoppedAt = (second: number): PairDeps => {
    let stop = (): void => undefined;
    return {
      stopped: () => ({ asked: new Promise<void>((resolve) => { stop = resolve; }), forget: () => undefined }),
      sleep: async (ms) => { elapsed += ms; if (elapsed >= second * 1000) stop(); },
    };
  };
  return { api, run, stoppedAt, removed, seconds: () => elapsed / 1000 };
}

const DOES = "Phones connect through Ordewell's relay, end-to-end encrypted: the relay cannot read what passes.";
const OFF: Partial<PhonesResponse> = { relay: null, link: 'off', remote: { on: false } };

describe('ordewell pair on and off', () => {
  let out: string[];
  let err: string[];
  beforeEach(() => {
    out = [];
    err = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => { out.push(line); });
    vi.spyOn(console, 'error').mockImplementation((line: string) => { err.push(line); });
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as typeof process.exit);
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('turns it on and off without asking again', async () => {
    const { run, api } = world({ 0: { ...OFF, phones: [OLD] } });
    await run(['on']);
    await run(['off']);
    expect(api.turnRemoteAccess.mock.calls).toEqual([[true], [false]]);
    expect(out).toEqual([
      `Remote access is on. ${DOES} Pair a phone with \`ordewell pair\`.`,
      'Remote access is off. Paired phones stay listed and cannot connect.',
    ]);
    expect(api.pairPhone).not.toHaveBeenCalled();
  });

  it.each([
    ['a task or a planner', { insideRun: true }, 'Only a person at this computer can turn remote access on or off, not a task or a planner.'],
    ['a script with no terminal', { interactive: false }, 'Only a person at this computer can turn remote access on or off: run this in a terminal.'],
  ] as const)('is refused to %s, before anything is asked of the server', async (_who, how, words) => {
    const { run, api } = world({ 0: OFF });
    for (const action of ['on', 'off']) await expect(run([action], how)).rejects.toThrow('exit 1');
    expect(err).toEqual([words, words]);
    expect(api.listPhones).not.toHaveBeenCalled();
    expect(api.turnRemoteAccess).not.toHaveBeenCalled();
  });

  it('asks nobody inside a run: a task that would pair is told the same', async () => {
    const { run, api } = world({ 0: OFF });
    await expect(run([], { insideRun: true })).rejects.toThrow('exit 1');
    expect(err).toEqual(['Only a person at this computer can turn remote access on or off, not a task or a planner.']);
    expect(api.turnRemoteAccess).not.toHaveBeenCalled();
  });

  it('knows a run by the marker every runner and planner carries', async () => {
    vi.stubEnv('ORDEWELL_RUNNER', '4242');
    const { run, api } = world({ 0: OFF });
    await expect(run(['on'], { insideRun: undefined })).rejects.toThrow('exit 1');
    expect(err[0]).toContain('not a task or a planner');
    expect(api.turnRemoteAccess).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });

  it('says what decides when the user named a relay, and changes nothing', async () => {
    const { run, api } = world({ 0: { relay: 'wss://mine.example', remote: { on: true, setIn: '/home/me/.ordewell/.env' } } });
    await expect(run(['off'])).rejects.toThrow('exit 1');
    expect(err).toEqual(['Phones connect through wss://mine.example, set by ORDEWELL_RELAY_URL in /home/me/.ordewell/.env. Change it there and restart Ordewell.']);
    expect(api.turnRemoteAccess).not.toHaveBeenCalled();
  });
});

describe('ordewell pair', () => {
  let out: string[];
  let err: string[];
  const text = () => out.join('\n');

  beforeEach(() => {
    out = [];
    err = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => { out.push(line); });
    vi.spyOn(console, 'error').mockImplementation((line: string) => { err.push(line); });
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as typeof process.exit);
  });
  afterEach(() => { vi.restoreAllMocks(); process.exitCode = undefined; });

  it('shows the code and its text, waits, and says which phone was paired', async () => {
    const { run, seconds } = world({ 0: { phones: [OLD] }, 5: { phones: [OLD, NEW] } });
    await run();

    expect(out.some((line) => line.includes('▀'))).toBe(true);
    expect(text().split('\n')).toContain(URI);
    expect(text()).toContain('It works once, until');
    expect(text()).toContain("Paired Ada's iPhone.");
    expect(text()).toContain(`ordewell pair remove ${NEW.id}`);
    expect(seconds()).toBe(5);
  });

  it('says where to get the app, once, before it asks for it', async () => {
    await world({ 1: { phones: [NEW] } }).run();
    const lines = text().split('\n');
    const get = 'Get the iPhone app: https://apps.apple.com/app/id6852482132';
    expect(lines.filter((line) => line.includes(get))).toEqual([get]);
    expect(lines.indexOf(get)).toBeLessThan(lines.findIndex((line) => line.startsWith('In Ordewell on your iPhone')));
  });

  it('shows the code to type under the one to scan, in plain ASCII, with the relay the app has to be told', async () => {
    const { run, api } = world({ 1: { phones: [NEW] } });
    await run();
    const lines = text().split('\n');
    const at = lines.indexOf('No camera? Type this code in the app:');
    expect(lines.slice(at).join('')).not.toContain('▀');
    expect(lines.slice(0, at).join('')).toContain('▀');
    expect(lines.slice(at, at + 5)).toEqual(['No camera? Type this code in the app:', '', '    K7QF  9MXT  3RDW', '', "The app also needs your relay's address: relay.example/mine"]);
    expect(api.typedCode.mock.calls).toEqual([[CODE]]);
  });

  it('names no relay when the app knows it', async () => {
    const { run, api } = world({ 1: { phones: [NEW] } });
    api.typedCode.mockResolvedValue({ code: 'K7QF9MXT3RDW' });
    await run();
    expect(text()).toContain('K7QF  9MXT  3RDW');
    expect(text()).not.toContain('address');
  });

  it('gives the code to type where nothing can be drawn', async () => {
    await world({ 1: { phones: [NEW] } }).run([], { terminal: () => undefined });
    expect(text()).toContain('K7QF  9MXT  3RDW');
  });

  it('says in one line that the relay takes no typed codes, and waits for a scan', async () => {
    const { run, api } = world({ 3: { phones: [NEW] } });
    api.typedCode.mockRejectedValue(new DaemonRefusal('No code to type: this relay does not offer them yet.', 409, { code: 'typed_code_unavailable' }));
    await run();
    expect(text()).toContain('No code to type: this relay does not offer them yet.');
    expect(text()).toContain("Paired Ada's iPhone.");
  });

  it('says nothing of a code to type on a daemon from before them', async () => {
    const { run, api } = world({ 3: { phones: [NEW] } });
    api.typedCode.mockRejectedValue(new DaemonRefusal('Failed to make a code to type', 404));
    await run();
    expect(text()).not.toMatch(/to type|No camera/);
    expect(text()).toContain("Paired Ada's iPhone.");
  });

  it('stops at once while the relay still takes its time over the code to type', async () => {
    const { run, api } = world({ 0: { phones: [OLD] } });
    api.typedCode.mockReturnValue(new Promise(() => undefined));
    await run([], { stopped: () => ({ asked: Promise.resolve(), forget: () => undefined }) });
    expect(api.endInvite.mock.calls).toEqual([[CODE]]);
  });

  it('says the code expired, and exits with an error', async () => {
    const { run, seconds } = world({ 0: { phones: [OLD] } });
    await expect(run()).rejects.toThrow('exit 1');

    expect(err).toEqual(['The code expired and no phone was paired. Run `ordewell pair` again for a new one.']);
    expect(seconds()).toBe(300);
  });

  // With nobody waiting, nobody would be told which phone took it (ADR-0088).
  it('puts the code away when it is stopped', async () => {
    const { run, api, stoppedAt, seconds } = world({ 0: { phones: [OLD] }, 60: { phones: [OLD, NEW] } });
    await run([], stoppedAt(4));

    expect(api.endInvite.mock.calls).toEqual([[CODE]]);
    expect(out.at(-1)).toBe('\nStopped. The code no longer works.');
    expect(seconds()).toBe(4);
    expect(process.exitCode).toBe(130);
  });

  it('puts the code away when it fails while it waits', async () => {
    const { run, api } = world({ 0: { phones: [OLD] } });
    api.listPhones.mockResolvedValueOnce({ relay: 'wss://relay.example', link: 'connected', phones: [OLD] }).mockResolvedValueOnce({ relay: 'wss://relay.example', link: 'connected', phones: [OLD] }).mockRejectedValue(new Error('Failed to list phones'));
    await expect(run()).rejects.toThrow('Failed to list phones');
    expect(api.endInvite).toHaveBeenCalledWith(CODE);
  });

  it('stays to name a phone that had just taken the code when it was stopped', async () => {
    const { run, api, stoppedAt } = world({ 0: { phones: [OLD] }, 9: { phones: [OLD, NEW] } });
    api.endInvite.mockResolvedValue({ ended: false });
    await run([], stoppedAt(4));

    expect(text()).toContain('A phone may just have used the code.');
    expect(text()).toContain("Paired Ada's iPhone.");
  });

  it('gives up on a phone that took the code and never said its name', async () => {
    const { run, api, stoppedAt, seconds } = world({ 0: { phones: [OLD] } });
    api.endInvite.mockResolvedValue({ ended: false });
    await run([], stoppedAt(4));

    expect(out.at(-1)).toBe('No phone was paired.');
    expect(seconds()).toBeLessThanOrEqual(24);
  });

  it('says so when the code could not be put away', async () => {
    const { run, api, stoppedAt } = world({ 0: { phones: [OLD] } });
    api.endInvite.mockRejectedValue(new Error('connect ECONNREFUSED'));
    await expect(run([], stoppedAt(4))).rejects.toThrow('exit 1');
    expect(err.join('\n')).toMatch(/The code could not be put away.*It works until .*ordewell pair list/s);
  });

  it('names a phone that took the code in its last second', async () => {
    const { run } = world({ 300: { phones: [NEW] } });
    await run();
    expect(text()).toContain("Paired Ada's iPhone.");
  });

  it('asks once whether to turn remote access on, and then goes on to the code', async () => {
    const { run, api } = world({ 0: OFF, 3: { phones: [NEW] } });
    const ask = vi.fn(async () => true);
    await run([], { ask });

    expect(out[0]).toBe(`Remote access is off. ${DOES}`);
    expect(ask.mock.calls).toEqual([['Turn it on?']]);
    expect(api.turnRemoteAccess.mock.calls).toEqual([[true]]);
    expect(text().split('\n')).toContain(URI);
    expect(text()).toContain("Paired Ada's iPhone.");
  });

  it('changes nothing and makes no code when the answer is no', async () => {
    const { run, api } = world({ 0: OFF });
    await run([], { ask: async () => false });
    expect(out.at(-1)).toBe('Nothing was changed.');
    expect(api.turnRemoteAccess).not.toHaveBeenCalled();
    expect(api.pairPhone).not.toHaveBeenCalled();
  });

  it('changes nothing where there is no terminal to ask in, and says which command turns it on', async () => {
    const { run, api } = world({ 0: OFF });
    await expect(run([], { interactive: false })).rejects.toThrow('exit 1');
    expect(err).toEqual(['Remote access is off. Turn it on with `ordewell pair on`, in a terminal.']);
    expect(api.turnRemoteAccess).not.toHaveBeenCalled();
    expect(api.pairPhone).not.toHaveBeenCalled();
  });

  it('says so when the server is from before the switch', async () => {
    const { run, api } = world({ 0: { relay: null, link: 'off' } });
    await expect(run()).rejects.toThrow('exit 1');
    expect(err).toEqual(['The running Ordewell server is older than this command. Run `ordewell stop --server`, then try again.']);
    expect(api.pairPhone).not.toHaveBeenCalled();
  });

  it('says what is wrong with a relay address that cannot be used, and which server to restart', async () => {
    const { run } = world({ 0: { relay: null, link: 'off', problem: "ORDEWELL_RELAY_URL is not a relay's address: not a WebSocket URL." } });
    await expect(run(['--port', '4001'])).rejects.toThrow('exit 1');

    expect(err[0]).toBe("ORDEWELL_RELAY_URL is not a relay's address: not a WebSocket URL.");
    expect(err[1]).toBe(`Put ORDEWELL_RELAY_URL=wss://<your relay> in ${globalEnvFile()}, then run \`ordewell stop --server --port 4001\` and \`ordewell pair\` again.`);
  });

  // A computer with no phone connects only once there is a code (ADR-0088).
  it('makes the code, then waits for the server to connect before it shows it', async () => {
    const { run, api, seconds } = world({ 0: { link: 'off' }, 6: { phones: [NEW] } });
    const list = api.listPhones.getMockImplementation()!;
    api.listPhones.mockImplementation(async () => ({ ...await list(), link: api.pairPhone.mock.calls.length > 0 && seconds() >= 3 ? 'connected' : 'off' }));
    await run();
    expect(out[0]).toBe('Connecting to the relay...');
    expect(out.indexOf(`${URI}\n`)).toBeGreaterThan(0);
    expect(api.pairPhone).toHaveBeenCalledTimes(1);
    expect(text()).toContain("Paired Ada's iPhone.");
  });

  it('puts the code away when it is stopped before the server connected', async () => {
    const { run, api, stoppedAt } = world({ 0: { link: 'off' } });
    await run([], stoppedAt(2));
    expect(api.endInvite.mock.calls).toEqual([[CODE]]);
    expect(text()).not.toContain(URI);
    expect(process.exitCode).toBe(130);
  });

  it('shows no code when the relay cannot be reached, and says why', async () => {
    const { run, api } = world({ 0: { link: 'connecting', problem: 'The relay could not be reached.' } });
    await expect(run()).rejects.toThrow('exit 1');
    expect(err.join('\n')).toContain('This computer cannot reach its relay, wss://relay.example');
    expect(err.join('\n')).toContain('The relay could not be reached.');
    expect(text()).not.toContain(URI);
    expect(api.endInvite.mock.calls).toEqual([[CODE]]);
  });

  it('says once that the relay was lost while it waits, and that it is back', async () => {
    const { run } = world({ 2: { link: 'connecting', problem: 'The connection to the relay was lost.' }, 6: { link: 'connected', problem: undefined }, 9: { phones: [NEW] } });
    await run();
    expect(out.filter((line) => line.startsWith('The connection to the relay was lost.'))).toHaveLength(1);
    expect(text()).toContain('Connected to the relay again.');
  });

  it('gives the text alone where the output is no terminal, or one too narrow for the code', async () => {
    await world({ 1: { phones: [NEW] } }).run([], { terminal: () => undefined });
    expect(text()).toContain(URI);
    expect(text()).not.toMatch(/▀|columns wide/);

    out.length = 0;
    await world({ 1: { phones: [NEW] } }).run([], { terminal: () => ({ columns: 50, rows: 60 }) });
    expect(text()).toContain(URI);
    expect(text()).not.toContain('▀');
    expect(text()).toMatch(/needs a window \d+ columns wide; this one has 50/);
  });

  it('says how tall the window must be when the code does not fit', async () => {
    await world({ 1: { phones: [NEW] } }).run([], { terminal: () => ({ columns: 80, rows: 24 }) });
    expect(text()).toMatch(/make the window \d+ lines tall/);
  });

  it('passes on what the daemon refuses', async () => {
    const { run, api } = world({});
    api.pairPhone.mockRejectedValue(new Error('Failed to pair a phone'));
    await expect(run()).rejects.toThrow('Failed to pair a phone');
  });
});

describe('ordewell pair list and remove', () => {
  let out: string[];
  let err: string[];
  beforeEach(() => {
    out = [];
    err = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => { out.push(line); });
    vi.spyOn(console, 'error').mockImplementation((line: string) => { err.push(line); });
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as typeof process.exit);
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('lists each phone with its id, name and when it was last seen, with no relay set too', async () => {
    const old = { ...OLD, lastSeen: new Date(Date.now() - 2 * 86_400_000 - 60_000).toISOString() };
    await world({ 0: { relay: null, link: 'off', phones: [old, NEW] } }).run(['list']);
    const lines = out.join('\n');
    expect(lines).toMatch(/AAAAAAAAAAAAAAAAAAAAAA {2}Old iPhone · Last seen 2 days ago/);
    expect(lines).toMatch(/BBBBBBBBBBBBBBBBBBBBBB {2}Ada's iPhone · Not seen since it was paired/);
  });

  it('says under a phone that its notices do not arrive', async () => {
    const words = 'Notices are not reaching this phone: the relay takes no more today.';
    await world({ 0: { phones: [{ ...OLD, notices: words }, NEW] } }).run(['list']);
    const lines = out.join('\n').split('\n');
    const at = lines.findIndex((line) => line.includes(words));
    expect(lines[at - 1]).toContain('Old iPhone');
    expect(lines[at + 1]).toContain("Ada's iPhone");
    expect(lines.filter((line) => line.includes('Notices'))).toHaveLength(1);
  });

  it('says why none of them can connect while remote access is off', async () => {
    await world({ 0: { ...OFF, phones: [OLD] } }).run(['list']);
    expect(out.at(-1)).toBe('  Remote access is off, so none can connect. Turn it on with `ordewell pair on`.');
  });

  it('says how to pair one when there are none', async () => {
    await world({}).run(['list']);
    expect(out).toEqual(['No phones are paired with this computer. Pair one with `ordewell pair`.']);
  });

  it('removes one by id or by name', async () => {
    const byId = world({ 0: { phones: [OLD, NEW] } });
    await byId.run(['remove', NEW.id]);
    expect(byId.removed).toEqual([NEW.id]);

    const byName = world({ 0: { phones: [OLD, NEW] } });
    await byName.run(['remove', 'Old', 'iPhone', '--port', '3742']);
    expect(byName.removed).toEqual([OLD.id]);
    expect(out.at(-1)).toBe('Removed Old iPhone. It can no longer reach this computer.');
  });

  it('takes an id that begins like a flag', async () => {
    const dashed = { ...NEW, id: '--BBBBBBBBBBBBBBBBBBBB' };
    const { run, removed } = world({ 0: { phones: [OLD, dashed] } });
    await run(['remove', dashed.id]);
    expect(removed).toEqual([dashed.id]);
  });

  it('removes none when two have the name, or none has', async () => {
    const twins = world({ 0: { phones: [OLD, { ...NEW, name: OLD.name }] } });
    await expect(twins.run(['remove', 'Old iPhone'])).rejects.toThrow('exit 1');
    expect(err.join('\n')).toContain(OLD.id);
    expect(err.join('\n')).toContain(NEW.id);

    await expect(twins.run(['remove', 'Another'])).rejects.toThrow('exit 1');
    expect(err.at(-1)).toContain('No phone "Another" is paired');
    expect(twins.removed).toEqual([]);
  });

  it('refuses an action it does not know, and remove with no phone', async () => {
    const { run, api } = world({});
    await expect(run(['lst'])).rejects.toThrow('exit 1');
    expect(err[0]).toBe('Unknown pair action: "lst"');
    await expect(run(['remove'])).rejects.toThrow('exit 1');
    expect(api.listPhones).not.toHaveBeenCalled();
  });
});
