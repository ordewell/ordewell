import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { DAEMON_CONTRACT, encodePairedPhones, encodeRelayFrame, generateEd25519, toBase64url, type DaemonProbe, type NoiseSession, type SessionLeaseRecord } from '@ordewell/core';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { removeDir } from '@ordewell/core/testing';
import { AT, PROJECT, startComputer, startDaemon, type Computer } from './linkHarness';
import { encodeRaw } from './rawCall';
import { PhoneSocket, TestPhone, until } from './testPhone';
import { TestRelay } from './testRelay';

const settled = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));

let relay: TestRelay;
let computer: Computer;
const said: string[] = [];

beforeEach(async () => {
  said.length = 0;
  vi.spyOn(console, 'error').mockImplementation((...line: unknown[]) => { said.push(line.join(' ')); });
  relay = await TestRelay.start();
  computer = await startComputer(relay);
});
afterEach(async () => {
  await computer.stopAll();
  await relay.stop();
  vi.restoreAllMocks();
});

describe('pairing', () => {
  it('lists a phone that scanned the code, and closes the invite', async () => {
    const phone = await computer.pairedPhone("Ada's iPhone");

    expect(computer.store.phones()).toMatchObject([{ name: "Ada's iPhone", relay: phone.key, noise: toBase64url(phone.noise.publicKey) }]);
    expect(relay.told.map((message) => message.type)).toEqual(['allowlist', 'pairing.open', 'allow', 'pairing.close']);
    expect((await phone.call('GET', '/api/server')).status).toBe(200);
  });

  it('lets the phone leave the pairing socket at once and return, still naming the invite', async () => {
    for (let round = 0; round < 3; round += 1) {
      const phone = new TestPhone();
      await phone.pair(computer.phones.pair().uri, `Phone ${round}`);
      phone.sleep();
      await phone.greet(phone.invite.pairing);
      await phone.connect();
      expect((await phone.call('GET', '/api/server')).status).toBe(200);
    }
    const order = relay.told.map((message) => message.type);
    expect(order).toEqual(['allowlist', ...Array.from({ length: 3 }, () => ['pairing.open', 'allow', 'pairing.close']).flat()]);
  });

  it('says when a paired phone was last here, and nothing of one that has not come back', async () => {
    const before = Date.now();
    await computer.pairedPhone('Mine');
    const other = new TestPhone();
    await other.pair(computer.phones.pair().uri, 'Other');
    await until(() => computer.store.phones().length === 2, 'the second phone');
    computer.link.look();

    const [mine, idle] = ['Mine', 'Other'].map((name) => computer.phones.list().phones.find((phone) => phone.name === name));
    expect(Date.parse(mine?.lastSeen ?? '')).toBeGreaterThanOrEqual(before);
    expect(idle).toBeDefined();
    expect(idle).not.toHaveProperty('lastSeen');
  });

  it('pairs one phone with one code', async () => {
    relay.dishonest = true;
    const { uri } = computer.phones.pair();
    const first = new TestPhone();
    await first.pair(uri, 'First');
    await until(() => computer.store.phones().length === 1, 'the first phone');

    const second = new TestPhone();
    const { relay: url, room, pairing } = second.scan(uri);
    second.socket = await PhoneSocket.open(url, room, second, pairing);
    void second.greetForPairing().catch(() => undefined);
    await settled();

    expect(second.socket.data).toEqual([]);
    expect(computer.store.phones().map((phone) => phone.name)).toEqual(['First']);
  });

  it('does not answer a phone with the wrong secret, and leaves the code for the right one', async () => {
    const { uri } = computer.phones.pair();
    const thief = new TestPhone();
    const { relay: url, room, pairing } = thief.scan(uri);
    await until(() => relay.told.some((message) => message.type === 'pairing.open'), 'the invite');
    thief.socket = await PhoneSocket.open(url, room, thief, pairing);
    void thief.greetForPairing(toBase64url(randomBytes(32))).catch(() => undefined);
    await settled();
    expect(thief.socket.data).toEqual([]);

    const owner = new TestPhone();
    await owner.pair(uri, 'Owner');
    await until(() => computer.store.phones().length === 1, 'the owner');
    expect(computer.store.phones()[0].name).toBe('Owner');
  });

  it('refuses an invite past its five minutes by its own clock, whatever the relay admits', async () => {
    const { uri } = computer.phones.pair();
    const phone = new TestPhone();
    const { relay: url, room, pairing } = phone.scan(uri);
    await until(() => relay.told.some((message) => message.type === 'pairing.open'), 'the invite');
    phone.socket = await PhoneSocket.open(url, room, phone, pairing);

    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5 * 60_000 + 1_000);
    void phone.greetForPairing().catch(() => undefined);
    await settled();
    expect(phone.socket.data).toEqual([]);
    expect(computer.store.phones()).toEqual([]);
  });

  it('drops a phone half way through an invite that a newer one replaced', async () => {
    relay.dishonest = true;
    const phone = new TestPhone();
    const { relay: url, room, pairing } = phone.scan(computer.phones.pair().uri);
    await until(() => relay.told.some((message) => message.type === 'pairing.open'), 'the invite');
    phone.socket = await PhoneSocket.open(url, room, phone, pairing);
    const session = await phone.greetForPairing();

    computer.phones.pair();
    for (const frame of session.send(Buffer.from(JSON.stringify({ v: 1, name: 'Late' })))) phone.socket.send(frame);
    await settled();

    expect(computer.store.phones()).toEqual([]);
  });

  it('is refused with a code that was put away before it was used', async () => {
    const { uri, id } = computer.phones.pair();
    const phone = new TestPhone();
    phone.scan(uri);
    await until(() => relay.told.some((message) => message.type === 'pairing.open'), 'the invite');
    expect(computer.phones.endInvite(id)).toBe(true);

    await until(() => relay.told.some((message) => message.type === 'pairing.close'), 'the relay to be told');
    relay.dishonest = true;
    phone.socket = await PhoneSocket.open(phone.invite.relay, phone.invite.room, phone, phone.invite.pairing);
    void phone.greetForPairing().catch(() => undefined);
    await settled(500);
    expect(phone.socket.data).toEqual([]);
    expect(computer.store.phones()).toEqual([]);
  });

  it('lists nothing for a first transport message that names no phone', async () => {
    const phone = new TestPhone();
    const { relay: url, room, pairing } = phone.scan(computer.phones.pair().uri);
    await until(() => relay.told.some((message) => message.type === 'pairing.open'), 'the invite');
    phone.socket = await PhoneSocket.open(url, room, phone, pairing);
    const session = await phone.greetForPairing();
    for (const frame of session.send(Buffer.from('{"v":1,"name":"two\\nlines"}'))) phone.socket.send(frame);

    // The invite was used, so it is closed at the relay, which then closes the phone.
    await until(() => phone.socket?.closed === 4010, 'the relay to close the phone');
    expect(computer.store.phones()).toEqual([]);
  });
});

describe('a phone that is not paired', () => {
  it('is answered nothing at all, even when the relay lets it in', async () => {
    relay.dishonest = true;
    const owner = await computer.pairedPhone();
    const stranger = new TestPhone();
    stranger.invite = owner.invite;
    stranger.socket = await PhoneSocket.open(relay.url, owner.invite.room, stranger);

    void stranger.connect().catch(() => undefined);
    // With its own Noise key under the paired phone's name, which a lying relay may put on it.
    const posing = new TestPhone();
    posing.invite = owner.invite;
    Object.assign(posing, { relay: owner.relay });
    posing.socket = stranger.socket;
    void posing.connect().catch(() => undefined);
    await settled();

    expect(relay.passed.filter(({ from, peer }) => from === 'computer' && peer === stranger.key)).toEqual([]);
    expect(computer.requests).toEqual([]);
  });
});

describe('a paired phone', () => {
  it('reads and drives the daemon through its own routes, named as the phone', async () => {
    const phone = await computer.pairedPhone();

    expect(await phone.call('GET', '/api/server')).toMatchObject({ status: 200, body: { port: computer.port } });
    expect((await phone.call('POST', `/api/approvals/s1/ap-1?${AT}`, { granted: true })).status).toBe(200);
    expect(computer.session.resolveApproval).toHaveBeenCalledWith('ap-1', true);
    expect((await phone.call('PATCH', '/api/settings', { run: { autorun: true } })).status).toBe(200);
    phone.follow(`/ws/session/s1?${AT}`);
    await until(() => computer.sockets.get('s1')?.length === 1, 'the stream');
    // The daemon itself knows each for a phone's, so its own rules stand behind the link's.
    expect(computer.requests).toHaveLength(3);
    expect(computer.local).toEqual([]);
  });

  it.each([
    ['stopping the daemon', 'POST', '/api/server/shutdown', undefined],
    ['inviting a phone', 'POST', '/api/phones/pair', undefined],
    ['listing the phones', 'GET', '/api/phones', undefined],
    ['removing a phone', 'DELETE', '/api/phones/x', undefined],
    ['turning remote access on', 'PUT', '/api/phones/remote', { on: true }],
    ['turning remote access off', 'PUT', '/api/phones/remote', { on: false }],
    ['a provider key', 'PATCH', '/api/settings', { env: { OPENAI_API_KEY: 'sk-x' } }],
    ['another relay', 'PATCH', '/api/settings', { env: { ORDEWELL_RELAY_URL: 'wss://mine.example' } }],
    ['a settings body that is not JSON', 'PATCH', '/api/settings', '{'],
    ['a route nobody marked', 'GET', '/api/unheard-of', undefined],
  ] as const)('is refused %s, before anything reaches the daemon', async (_what, method, path, body) => {
    const phone = await computer.pairedPhone();
    const answer = await phone.call(method, path, body);

    expect(answer.status).toBe(403);
    expect(answer.body.error).toMatch(/^Refused/);
    expect(computer.requests).toEqual([]);
    expect(computer.stop).not.toHaveBeenCalled();
  });

  it.each([
    '/api/../api/server/shutdown', '/api//server', '/api/%73erver/shutdown', '//evil.example/api/server', '/api/server#x', '/api\\server',
  ])('ends its channel by a path with two readings: %s', async (path) => {
    const phone = await computer.pairedPhone();
    // Past the phone's own check, as an app that is not ours would send it: its first call.
    phone.sendRaw(encodeRaw(1, { method: 'GET', path }));

    await until(() => phone.ended !== undefined, 'the channel to end');
    expect(phone.ended).toMatchObject({ by: 'them', code: 'protocol', detail: 'bad-field' });
    expect(computer.requests).toEqual([]);
    // And it may come back.
    await phone.connect();
    expect((await phone.call('GET', '/api/server')).status).toBe(200);
  });

  it('is sent a large answer in frames iOS still takes once the relay has compressed them', async () => {
    const phone = await computer.pairedPhone();
    computer.pool.getSettings.mockReturnValue({ note: 'x'.repeat(400_000) });
    relay.passed.length = 0;

    const answer = await phone.call('GET', `/api/settings?${AT}`);

    expect(answer.body.note).toHaveLength(400_000);
    // Ciphertext does not shrink: deflate adds to it, most with its smallest tables, and iOS holds what arrives to the relay's largest frame.
    const compressed = relay.passed.filter(({ from }) => from === 'computer').map(({ payload }) => deflateRawSync(encodeRelayFrame({ kind: 'data', peer: phone.key, payload }), { memLevel: 1 }).length);
    expect(compressed.length).toBeGreaterThan(5);
    expect(Math.max(...compressed)).toBeLessThanOrEqual(65_568);
  });

  it("is held to the daemon's body cap", async () => {
    const phone = await computer.pairedPhone();
    const answer = await phone.call('POST', `/api/approvals/s1/ap-1?${AT}`, { granted: true, pad: 'x'.repeat(10 * 1024 * 1024) });
    expect(answer.status).toBe(413);
    expect(computer.session.resolveApproval).not.toHaveBeenCalled();
  });

  it('has a few reads at a time done, the rest in turn, and anything else at once', async () => {
    const phone = await computer.pairedPhone();
    const waiting: Array<() => void> = [];
    let most = 0;
    computer.pool.discoverPlannerCatalogs.mockImplementation(() => new Promise<undefined>((resolve) => {
      waiting.push(() => resolve(undefined));
      most = Math.max(most, waiting.length);
    }));
    const reads = Array.from({ length: 12 }, () => phone.call('GET', `/api/settings?${AT}`));
    await until(() => waiting.length === 4, 'the first reads');
    await settled();
    expect((await phone.call('POST', `/api/approvals/s1/ap-1?${AT}`, { granted: true })).status).toBe(200);
    expect(computer.requests.filter((line) => line.startsWith('GET /api/settings'))).toHaveLength(4);

    let done = false;
    const all = Promise.all(reads).then((answers) => { done = true; return answers; });
    await until(() => { waiting.splice(0).forEach((finish) => finish()); return done; }, 'the rest');
    expect((await all).map(({ status }) => status)).toEqual(Array.from({ length: 12 }, () => 200));
    expect(most).toBeLessThanOrEqual(4);
  });

  it('is told to wait when it asks for more than any app would', async () => {
    const phone = await computer.pairedPhone();
    const statuses: number[] = [];
    for (let round = 0; round < 8; round += 1) {
      statuses.push(...(await Promise.all(Array.from({ length: 60 }, () => phone.call('GET', '/api/server')))).map((answer) => answer.status));
    }
    expect(statuses).toContain(429);
    expect(statuses.slice(0, 200).every((status) => status === 200)).toBe(true);
  });
});

describe('a session a phone starts', () => {
  const at = (folder: string) => `/api/plans/new-1/converse/start?workspace=${encodeURIComponent(folder)}`;

  it('starts in a project of this computer and nowhere else', async () => {
    const phone = await computer.pairedPhone();
    expect((await phone.call('GET', '/api/workspaces/projects')).body).toEqual({ projects: [{ path: PROJECT, lastUsedAt: '2026-01-01T00:00:00.000Z' }] });

    expect(await phone.call('POST', at(join(PROJECT, 'elsewhere')), { goal: 'x' })).toMatchObject({ status: 403 });
    expect(await phone.call('POST', '/api/plans/new-1/converse/start', { goal: 'x' })).toMatchObject({ status: 403 });
    expect(computer.pool.startPlanning).not.toHaveBeenCalled();

    expect((await phone.call('POST', at(PROJECT), { goal: 'Ship it' })).status).toBe(200);
    expect(computer.pool.startPlanning).toHaveBeenCalledTimes(1);
    expect(computer.pool.startOnce).toHaveBeenCalledWith('new-1', PROJECT, expect.any(Function));
    expect(computer.local).toEqual([]);
  });

  it('is never handed to another daemon, which would take the phone for a local client', async () => {
    const other = await startDaemon();
    other.listen();
    await computer.stopAll();
    const host = { kind: 'daemon', port: other.port } as const;
    computer = await startComputer(relay, {
      holder: () => ({ hostId: 'h', pid: 42, since: '', heartbeatAt: '', host }) as unknown as SessionLeaseRecord,
      token: () => other.token,
      probe: async () => ({ kind: 'daemon', identity: { pid: 42, contract: DAEMON_CONTRACT } }) as unknown as DaemonProbe,
    });
    try {
      const phone = await computer.pairedPhone();
      // Its other calls do go to the session's holder.
      await phone.call('POST', `/api/approvals/new-1/ap-1?workspace=${encodeURIComponent(PROJECT)}`, { granted: true });
      expect(other.requests).toHaveLength(1);
      expect((await phone.call('POST', at(PROJECT), { goal: 'x' })).status).toBe(200);
      expect(other.requests).toHaveLength(1);
      expect(computer.pool.startPlanning).toHaveBeenCalledTimes(1);
    } finally {
      await other.close();
    }
  });

  it('is not started for a phone that was removed, nor is a setting of it changed', async () => {
    relay.dishonest = true;
    const phone = await computer.pairedPhone();
    computer.phones.remove(computer.store.phones()[0].id);
    const before = computer.requests.length;
    void phone.ask('GET', '/api/workspaces/projects');
    void phone.ask('POST', at(PROJECT), { goal: 'x' });
    void phone.ask('PATCH', '/api/settings', { run: { autorun: true } });
    void phone.ask('PUT', `/api/runners/claude-code?${AT}`, { enabled: false, sessionId: 's1' });
    void phone.ask('POST', `/api/plans/s1/tasks/t1/card-edit?workspace=${encodeURIComponent(PROJECT)}`, { kind: 'runner', runner: 'codex' });
    await settled();
    expect(computer.requests).toHaveLength(before);
    expect(computer.pool.startPlanning).not.toHaveBeenCalled();
    expect(computer.pool.updateRunSettings).not.toHaveBeenCalled();
  });
});

describe('a phone that does not read what it asked for', () => {
  let folder: string;
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'ordewell-large-'));
    computer.pool.isProject.mockReturnValue(true);
    // 60 MiB once it is an answer, in base64: two of them are near all the computer keeps for one phone.
    writeFileSync(join(folder, 'large.png'), Buffer.alloc(45 * 1024 * 1024));
  });
  afterEach(() => removeDir(folder));

  it('is kept two whole answers at most, and is served again once it has let them go', async () => {
    const phone = await computer.pairedPhone();
    const stream = phone.follow(`/ws/session/s1?${AT}`);
    await until(() => stream.frames.length === 1, 'the stream');
    // It goes on answering and grants no more of any answer.
    Object.assign(phone.channel as object, { nextCredit: () => undefined });
    const first = stream.id + 1;
    const ends: string[] = [];
    const path = `/api/files/content?workspace=${encodeURIComponent(folder)}&repo=.&path=large.png&encoding=base64`;
    for (let i = 0; i < 6; i += 1) void phone.ask('GET', path).then((end) => ends.push('closed' in end ? end.closed : String(end.status)));

    await until(() => ends.length >= 4, 'the answers there was no room for', 20_000);
    await settled();
    // The daemon did take each, so none may say it was never asked: a phone would offer to send it again.
    expect(ends).toEqual(['failed', 'failed', 'failed', 'failed']);
    // A short answer still fits, and a frame that does not ends its stream.
    expect((await phone.call('GET', '/api/server')).status).toBe(200);
    computer.sockets.get('s1')?.[0].send(JSON.stringify({ type: 'text', text: 'x'.repeat(12 * 1024 * 1024) }));
    await until(() => stream.closed !== undefined, 'the stream to be closed');
    expect(stream.closed?.code).toBe('behind');

    for (let id = first; id < first + 6; id += 1) phone.channel?.close(id, 'cancelled');
    phone.flush();
    void phone.ask('GET', path).then((end) => ends.push(JSON.stringify(end)));
    expect(await phone.responds()).toBe(true);
    await settled(500);
    expect(ends).toHaveLength(4);
  });
});

describe('a session stream', () => {
  it('carries the frames the daemon sends its clients, and says who follows', async () => {
    const phone = await computer.pairedPhone('Pocket');
    const stream = phone.follow(`/ws/session/s1?${AT}`);
    await until(() => stream.frames.length > 0, 'the first frame');
    expect(stream.frames[0]).toEqual({ type: 'connected', sessionId: 's1' });

    const [socket] = computer.sockets.get('s1') ?? [];
    socket.send(JSON.stringify({ type: 'approval_request', sessionId: 's1', id: 'ap-1' }));
    await until(() => stream.frames.length > 1, 'the next frame');
    expect(stream.frames[1]).toEqual({ type: 'approval_request', sessionId: 's1', id: 'ap-1' });
    expect(computer.pool.subscribe.mock.calls[0][3]).toEqual({ id: computer.store.phones()[0].id, name: 'Pocket' });
  });

  it("ends with the daemon's own close code", async () => {
    const phone = await computer.pairedPhone();
    const stream = phone.follow(`/ws/session/s1?${AT}`);
    await until(() => computer.sockets.get('s1')?.length === 1, 'the stream');
    computer.sockets.get('s1')?.[0].close(4410, 'Disconnected on this computer');
    await until(() => stream.closed !== undefined, 'the close');
    expect(stream.closed).toEqual({ code: 'ended', socket: 4410, detail: 'Disconnected on this computer' });
  });

  it('is refused where a phone may not listen', async () => {
    const phone = await computer.pairedPhone();
    const stream = phone.follow('/ws/admin');
    await until(() => stream.closed !== undefined, 'the refusal');
    expect(stream.closed?.code).toBe('refused');
  });

  it('is asked for in few frames, since the relay counts each one', async () => {
    const phone = await computer.pairedPhone();
    phone.follow(`/ws/session/s1?${AT}`);
    await until(() => computer.sockets.get('s1')?.length === 1, 'the stream');

    expect(computer.pool.meter.mock.calls).toEqual([[computer.sockets.get('s1')?.[0]]]);
  });

  it('is closed as behind when the phone stops reading, and the daemon keeps nothing for it', async () => {
    const phone = await computer.pairedPhone();
    const stream = phone.follow(`/ws/session/s1?${AT}`);
    await until(() => computer.sockets.get('s1')?.length === 1, 'the stream');
    // The app hangs: it reads its socket and grants nothing.
    const { onData } = phone.socket as PhoneSocket;
    const held: Uint8Array[] = [];
    (phone.socket as PhoneSocket).onData = (payload) => { held.push(payload); };
    const [socket] = computer.sockets.get('s1') ?? [];
    for (let i = 0; i < 40; i += 1) socket.send(JSON.stringify({ type: 'text', text: 'x'.repeat(64 * 1024) }));
    await until(() => computer.sockets.get('s1')?.length === 0, "the daemon's socket to close");

    for (const payload of held) onData?.(payload);
    (phone.socket as PhoneSocket).onData = onData;
    await until(() => stream.closed !== undefined, 'the close');
    expect(stream.closed?.code).toBe('behind');
    expect((await phone.call('GET', '/api/server')).status).toBe(200);
  });

  it('is left when the phone gives it up', async () => {
    const phone = await computer.pairedPhone();
    const stream = phone.follow(`/ws/session/s1?${AT}`);
    await until(() => computer.sockets.get('s1')?.length === 1, 'the stream');
    phone.channel?.close(stream.id, 'cancelled');
    phone.flush();
    await until(() => computer.sockets.get('s1')?.length === 0, "the daemon's socket to close");
  });
});

describe('sleeping and returning', () => {
  it("closes the phone's streams when it leaves, and serves it again when it returns", async () => {
    const phone = await computer.pairedPhone();
    phone.follow(`/ws/session/s1?${AT}`);
    await until(() => computer.sockets.get('s1')?.length === 1, 'the stream');

    phone.sleep();
    await until(() => computer.sockets.get('s1')?.length === 0, 'the stream to be left');

    await phone.connect();
    const stream = phone.follow(`/ws/session/s1?${AT}`);
    await until(() => stream.frames.length > 0, 'the stream again');
    expect(stream.frames[0].type).toBe('connected');
  });

  it('takes a new greeting on a socket whose session was lost', async () => {
    const phone = await computer.pairedPhone();
    await phone.connect();
    expect((await phone.call('GET', '/api/server')).status).toBe(200);
  });

  it('is let in again by a relay that lost everything it stored, told the list before anything else', async () => {
    const phone = await computer.pairedPhone();
    computer.phones.pair();
    relay.told.length = 0;
    relay.forget();
    await until(() => relay.told.length === 2, 'the computer to return');
    expect(relay.told.map((message) => message.type)).toEqual(['allowlist', 'pairing.open']);
    expect(relay.told[0]).toEqual({ type: 'allowlist', phones: [phone.key] });

    await phone.connect();
    expect((await phone.call('GET', '/api/server')).status).toBe(200);
  });

  it('comes back after the relay went away', async () => {
    const phone = await computer.pairedPhone();
    phone.follow(`/ws/session/s1?${AT}`);
    await until(() => computer.sockets.get('s1')?.length === 1, 'the stream');
    relay.computer?.terminate();
    await until(() => computer.sockets.get('s1')?.length === 0, 'the stream to be left');
    await until(() => relay.computers.length === 2, 'the computer to return');
    await until(() => relay.told.filter((message) => message.type === 'allowlist').length === 2, 'the list again');

    await phone.connect();
    expect((await phone.call('GET', '/api/server')).status).toBe(200);
  });
});

describe('a phone or a relay that says nothing', () => {
  /** Moves the clock `seconds` on, looking at the files as often as the link does. */
  const pass = (seconds: number, step: number) => {
    const real = Date.now();
    const clock = vi.spyOn(Date, 'now');
    for (let at = step; at <= seconds; at += step) {
      clock.mockReturnValue(real + at * 1000);
      computer.link.look();
    }
  };

  it('is let go after a minute and a half, with its streams', async () => {
    const phone = await computer.pairedPhone();
    phone.follow(`/ws/session/s1?${AT}`);
    await until(() => computer.sockets.get('s1')?.length === 1, 'the stream');
    pass(80, 10);
    await settled();
    expect(phone.ended).toBeUndefined();

    pass(100, 10);
    vi.mocked(Date.now).mockRestore();
    await until(() => phone.ended !== undefined, 'the word');
    expect(phone.ended?.code).toBe('going-away');
    await until(() => computer.sockets.get('s1')?.length === 0, 'the stream to be left');
  });

  it('is kept while its socket is, once its REKEY has proved it, with no channel yet', async () => {
    const phone = await computer.pairedPhone();
    phone.sleep();
    await phone.greet();
    await settled();
    pass(600, 10);
    vi.mocked(Date.now).mockRestore();
    // Its channel opens in the session it has.
    await phone.open(phone.session as NoiseSession);
    expect((await phone.call('GET', '/api/server')).status).toBe(200);
  });

  it('is dialled again at once when the computer wakes', async () => {
    await computer.pairedPhone();
    pass(20, 20);
    vi.mocked(Date.now).mockRestore();
    await until(() => relay.computers.length === 2, 'another connection');
  });
});

describe('removing a phone', () => {
  it('cuts its live connection at once and refuses it from then on, whatever the relay does', async () => {
    relay.dishonest = true;
    const phone = await computer.pairedPhone();
    const stream = phone.follow(`/ws/session/s1?${AT}`);
    // Its first frame, and not only its socket: one still on its way would count as heard after the removal.
    await until(() => stream.frames.length === 1, 'the stream');
    const heard = stream.frames.length;
    const [socket] = computer.sockets.get('s1') ?? [];
    const asked = computer.requests.length;

    computer.phones.remove(computer.store.phones()[0].id);
    socket.send(JSON.stringify({ type: 'text', text: 'after the removal' }));
    void phone.ask('GET', '/api/server');
    await settled();

    expect(relay.told.at(-1)).toEqual({ type: 'revoke', phone: phone.key });
    expect(computer.sockets.get('s1')).toEqual([]);
    expect(stream.frames).toHaveLength(heard);
    expect(computer.requests).toHaveLength(asked);
    // The relay still carries it: the computer answers nothing.
    const passed = relay.passed.filter(({ from }) => from === 'computer').length;
    void phone.connect().catch(() => undefined);
    await settled();
    expect(relay.passed.filter(({ from }) => from === 'computer')).toHaveLength(passed);
  });

  it('acts on nothing from a phone another process removed, before its next look at the files', async () => {
    const phone = await computer.pairedPhone();
    // As another daemon, or `ordewell` itself, writes it.
    writeFileSync(join(computer.store.dir, 'devices.json'), encodePairedPhones({ v: 1, phones: [] }));
    void phone.ask('POST', `/api/approvals/s1/ap-1?${AT}`, { granted: true });
    await until(() => relay.told.some((message) => message.type === 'revoke'), 'the relay to be told');
    expect(computer.session.resolveApproval).not.toHaveBeenCalled();
  });

  it('leaves the other phones as they are', async () => {
    const [kept, lost] = [await computer.pairedPhone('Kept'), await computer.pairedPhone('Lost')];
    computer.phones.remove(computer.store.phones().find((phone) => phone.name === 'Lost')?.id ?? '');
    await until(() => lost.socket?.closed === 4003, 'the relay to close it');
    expect((await kept.call('GET', '/api/server')).status).toBe(200);
  });

  it('lets no phone in while the list cannot be read', async () => {
    const phone = await computer.pairedPhone();
    const listed = readFileSync(join(computer.store.dir, 'devices.json'), 'utf8');
    writeFileSync(join(computer.store.dir, 'devices.json'), '{ damaged');
    void phone.ask('GET', '/api/server');
    await settled();
    expect(computer.requests).toEqual([]);

    // The relay hears nothing of it: the app takes its refusal for a removal, and stops asking for good.
    relay.told.length = 0;
    relay.computer?.terminate();
    await until(() => relay.computers.length === 2 && relay.computer !== undefined, 'the computer to return');
    await settled();
    expect(relay.told).toEqual([]);
    writeFileSync(join(computer.store.dir, 'devices.json'), listed);
    await until(() => relay.told.length === 1, 'the list, now it can be read');
    expect(relay.told).toEqual([{ type: 'allowlist', phones: [phone.key] }]);
    await phone.connect();
    expect((await phone.call('GET', '/api/server')).status).toBe(200);
  });
});

describe('a relay that lies', () => {
  it('gets nothing done with a greeting it recorded', async () => {
    const phone = await computer.pairedPhone();
    phone.sleep();
    await until(() => !relay.phones.has(phone.key), 'the phone to leave');
    const answers = relay.passed.filter(({ from }) => from === 'computer').length;

    relay.toComputer({ kind: 'data', peer: phone.key, payload: phone.greetings.at(-1) as Uint8Array });
    await until(() => relay.passed.filter(({ from }) => from === 'computer').length > answers, 'the answer to the replay');
    // All a replay earns is a reply nobody can read. Every frame the phone ever sent, played after it, opens nothing.
    for (const { payload } of relay.passed.filter(({ from }) => from === 'phone')) relay.toComputer({ kind: 'data', peer: phone.key, payload });
    await settled();
    expect(computer.requests).toEqual([]);
  });

  it("ends the session when it repeats, changes or renames a phone's frame, and repeats no request", async () => {
    const [phone, other] = [await computer.pairedPhone('One'), await computer.pairedPhone('Two')];
    await phone.call('POST', `/api/approvals/s1/ap-1?${AT}`, { granted: true });
    const frames = relay.passed.filter(({ from, peer }) => from === 'phone' && peer === phone.key).map(({ payload }) => payload);
    for (const payload of frames) relay.toComputer({ kind: 'data', peer: phone.key, payload });
    for (const payload of frames) relay.toComputer({ kind: 'data', peer: other.key, payload });
    await settled();
    expect(computer.session.resolveApproval).toHaveBeenCalledTimes(1);

    await phone.connect();
    expect((await phone.call('GET', '/api/server')).status).toBe(200);
  });

  it('is dropped for a frame outside the protocol, and dialled again', async () => {
    await computer.pairedPhone();
    for (const [i, lie] of ['text', Buffer.from([9, 9]), Buffer.concat([Buffer.from([2]), Buffer.from('{"type":"allow"}')])].entries()) {
      relay.toComputer(lie);
      await until(() => relay.computers.length === i + 2, 'another connection', 20_000);
      await until(() => relay.computer !== undefined, 'it to be in');
    }
    await until(() => computer.phones.list().link === 'connected', 'the link to say so');
  });

  it('answers a flood of greetings only so many times', async () => {
    relay.dishonest = true;
    const phone = await computer.pairedPhone();
    const greeting = phone.greetings.at(-1) as Uint8Array;
    const answers = () => relay.passed.filter(({ from }) => from === 'computer').length;
    const before = answers();
    for (let i = 0; i < 500; i += 1) relay.toComputer({ kind: 'data', peer: phone.key, payload: greeting });
    await settled(300);
    expect(answers() - before).toBeLessThanOrEqual(12);
  });

  describe.each<[string, (relay: TestRelay) => void]>([
    ['frames of no phone', (from) => from.toComputer({ kind: 'data', peer: toBase64url(randomBytes(32)), payload: randomBytes(128) })],
    ['news of phones', (from) => from.toComputer({ kind: 'control', message: { type: 'presence', peer: toBase64url(randomBytes(32)), online: true } })],
    ['pings', (from) => from.computer?.ping()],
    ['pongs nobody asked for', (from) => from.computer?.pong()],
  ])('and floods the computer with %s', (_what, send) => {
    it('is hung up on, and not dialled again for a minute', async () => {
      await computer.pairedPhone();
      const connected = relay.computers.length;
      const flooded = relay.computer;
      /** The computer read everything so far, or reads no more. */
      const heard = () => new Promise<void>((resolve) => {
        const late = setTimeout(resolve, 200);
        const mark = String(Math.random());
        flooded?.on('pong', function answered(data: Buffer) {
          if (data.toString() !== mark) return;
          flooded.off('pong', answered);
          clearTimeout(late);
          resolve();
        });
        flooded?.ping(mark);
      });
      for (let i = 0; i < 30_000 && relay.computer === flooded; i += 1) {
        send(relay);
        // Paced: `ws` itself hangs up on pings that come faster than it answers.
        if (i % 50 === 49) await heard();
      }
      await until(() => computer.phones.list().link === 'connecting', 'the link to be dropped');
      expect(computer.phones.list().problem).toBe('The relay sent far more than any phone would. Trying again in a minute.');
      // Any other loss is dialled again within a second.
      await settled(1_500);
      expect(relay.computers).toHaveLength(connected);
    });
  });

  // The pieces of one message are read and never told of, so no count of messages holds them.
  describe('and cuts a message into pieces', () => {
    const cut = (bytes: Uint8Array, size: number, empty = 0) => {
      for (let at = 0; at < bytes.length; at += size) relay.computer?.send(bytes.subarray(at, at + size), { fin: false });
      for (let i = 0; i < empty; i += 1) relay.computer?.send(Buffer.alloc(0), { fin: false });
      relay.computer?.send(Buffer.alloc(0), { fin: true });
    };
    const frame = (bytes: number) => encodeRelayFrame({ kind: 'data', peer: toBase64url(randomBytes(32)), payload: randomBytes(bytes) });

    it('is heard when they are what a proxy could make of the largest one', async () => {
      const phone = await computer.pairedPhone();
      const connected = relay.computers.length;
      for (let i = 0; i < 20; i += 1) cut(frame(65_535), 4_096);
      expect((await phone.call('GET', '/api/server')).status).toBe(200);
      expect(relay.computers).toHaveLength(connected);
    });

    it('is hung up on for a minute when they are far more', async () => {
      await computer.pairedPhone();
      const connected = relay.computers.length;
      cut(frame(128), 1_024, 200);
      await until(() => computer.phones.list().link === 'connecting', 'the link to be dropped');
      expect(computer.phones.list().problem).toBe('The relay sent far more than any phone would. Trying again in a minute.');
      await settled(1_500);
      expect(relay.computers).toHaveLength(connected);
    });
  });

  it('is heard out while its frames are a phone\'s, however many', async () => {
    const phone = await computer.pairedPhone();
    for (let i = 0; i < 12_000; i += 1) {
      phone.channel?.ping();
      phone.flush();
      if (i % 1000 === 999) await new Promise((resolve) => setImmediate(resolve));
    }
    expect(await phone.responds()).toBe(true);
    expect((await phone.call('GET', '/api/server')).status).toBe(200);
  });

  it('gets nothing done with random bytes under any key', async () => {
    await computer.pairedPhone();
    computer.phones.pair();
    for (let i = 0; i < 200; i += 1) {
      relay.toComputer({ kind: 'data', peer: toBase64url(generateEd25519().publicKey), payload: randomBytes(i % 2 ? 128 : 1 + (i * 300)) });
    }
    await settled();
    expect(computer.requests).toEqual([]);
    expect(computer.store.phones()).toHaveLength(1);
  });
});

describe('what the link says', () => {
  it('shows why the relay would not let it in, in words of its own', async () => {
    await computer.pairedPhone();
    relay.refuseWith = 401;
    relay.computer?.terminate();
    await until(() => computer.phones.list().problem?.includes('clock') === true, 'the reason');
    expect(computer.phones.list()).toMatchObject({ link: 'connecting', relay: relay.url });
  });

  it('writes no key, invite, name or message to the log', async () => {
    const { uri } = computer.phones.pair();
    const phone = new TestPhone();
    await phone.pair(uri, 'Secret name');
    await until(() => computer.store.phones().length === 1, 'the phone');
    await phone.connect();
    await phone.call('PATCH', '/api/settings', { env: { OPENAI_API_KEY: 'sk-secret' } });
    relay.toComputer({ kind: 'control', message: { type: 'error', code: 'too-many-phones', detail: 'the relay may say anything here' } });
    relay.toComputer('text');
    await settled();

    const { noise, relay: key } = computer.store.identity();
    const log = said.join('\n');
    expect(log).toContain('a phone was paired');
    for (const secret of [
      phone.invite.secret, phone.invite.pairing, uri, noise.private, noise.public, key.private, key.public, phone.key, 'Secret name', 'sk-secret',
      'the relay may say anything here',
    ]) expect(log).not.toContain(secret);
  });
});

describe('stopping', () => {
  it('tells its phones the computer is going, and leaves the link for another daemon', async () => {
    const phone = await computer.pairedPhone();
    await computer.link.stop();
    await until(() => phone.ended !== undefined, 'the word');
    expect(phone.ended).toMatchObject({ by: 'them', code: 'going-away' });
    expect(computer.phones.list().link).toBe('off');

    // A look asked for meanwhile takes nothing back.
    computer.phones.pair();
    await settled();
    expect(computer.phones.list().link).toBe('off');
    expect(relay.computers).toHaveLength(1);
  });
});
