import { mkdirSync, mkdtempSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DAEMON_CONTRACT, globalDataDir, type DaemonProbe, type SessionLeaseRecord } from '@ordewell/core';
import { removeDir } from '@ordewell/core/testing';
import { Doors, sessionOfCall, sessionOfStream, type DoorProbes } from '../doors';
import { AT, PROJECT, startComputer, startDaemon, type Computer } from './linkHarness';
import { until } from './testPhone';
import { TestRelay } from './testRelay';

const url = (path: string) => new URL(path, 'http://daemon');

describe('the session a request answers for', () => {
  it('is in the path of a live row, with its workspace', () => {
    expect(sessionOfCall('POST', url('/api/plans/s%201/execute?workspace=%2Fw'), undefined)).toEqual({ sessionId: 's 1', workspace: '/w' });
    expect(sessionOfCall('POST', url('/api/approvals/s1/a1?workspace=%2Fw'), undefined)).toEqual({ sessionId: 's1', workspace: '/w' });
    expect(sessionOfCall('GET', url('/api/sessions/s1/children/c1?workspace=%2Fw'), undefined)).toEqual({ sessionId: 's1', workspace: '/w' });
  });

  it('is in the query or the body where the row says so', () => {
    expect(sessionOfCall('GET', url('/api/settings?workspace=%2Fw&sessionId=s1'), undefined)).toEqual({ sessionId: 's1', workspace: '/w' });
    expect(sessionOfCall('PATCH', url('/api/settings'), { sessionId: 's1', workspace: '/w' })).toEqual({ sessionId: 's1', workspace: '/w' });
  });

  it('is none for a row that is the daemon\'s own, or a request naming no workspace', () => {
    expect(sessionOfCall('POST', url('/api/sessions/s1/load?workspace=%2Fw'), undefined)).toBeUndefined();
    expect(sessionOfCall('GET', url('/api/git/status?workspace=%2Fw&sessionId=s1'), undefined)).toBeUndefined();
    expect(sessionOfCall('POST', url('/api/plans/s1/execute'), undefined)).toBeUndefined();
  });

  it('is the root of the stream followed', () => {
    expect(sessionOfStream(url('/ws/session/s1/child/c1?workspace=%2Fw'))).toEqual({ sessionId: 's1', workspace: '/w' });
    expect(sessionOfStream(url('/ws/session/s1'))).toBeUndefined();
  });
});

describe('the daemon that answers', () => {
  const own = { port: 1, token: 'own' };
  const ref = { sessionId: 's1', workspace: '/w' };
  const lease = (host: SessionLeaseRecord['host']): SessionLeaseRecord => ({ hostId: 'h', pid: 42, host, since: '', heartbeatAt: '', runnerGroups: [] });
  const daemon = (contract?: number, pid = 42): DaemonProbe => ({ kind: 'daemon', identity: { pid, ...(contract === undefined ? {} : { contract }) } });
  const probes = (over: Partial<DoorProbes>): DoorProbes => ({
    holder: () => lease({ kind: 'daemon', port: 2 }), token: () => 'theirs', probe: async () => daemon(DAEMON_CONTRACT), ...over,
  });

  it('is the holder, asked who it is once for a burst of calls', async () => {
    const probe = vi.fn(async () => daemon(DAEMON_CONTRACT));
    const doors = new Doors(own, probes({ probe }));
    expect(await doors.for(ref)).toEqual({ port: 2, token: 'theirs' });
    expect(await doors.for(ref)).toEqual({ port: 2, token: 'theirs' });
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it.each<[string, Partial<DoorProbes>]>([
    ['nobody holds it', { holder: () => null }],
    ['this daemon holds it', { holder: () => lease({ kind: 'daemon', port: 1 }) }],
    ['a VS Code window holds it', { holder: () => lease({ kind: 'vscode' }) }],
    ['its holder does not say how to reach it', { holder: () => lease(undefined) }],
    ['its folder cannot be read', { holder: () => { throw new Error('EACCES'); } }],
    ['its holder has no token here', { token: () => undefined }],
    ['its holder refuses that token', { probe: async () => ({ kind: 'unauthorized', tokenPresented: true }) }],
    ['its holder speaks another contract', { probe: async () => daemon(DAEMON_CONTRACT - 1) }],
    ['its holder names no contract', { probe: async () => daemon() }],
  ])('is this one when %s', async (_when, over) => {
    expect(await new Doors(own, probes(over)).for(ref)).toBe(own);
  });

  it.each<[string, DaemonProbe]>([
    ['is gone', { kind: 'unreachable' }],
    ['is another process now', daemon(DAEMON_CONTRACT, 43)],
    ['cannot say who it is', { kind: 'unverifiable' }],
  ])('is none when the holder %s', async (_when, answer) => {
    expect(await new Doors(own, probes({ probe: async () => answer })).for(ref)).toBeUndefined();
  });
});

describe('a session another daemon on the computer holds', () => {
  let relay: TestRelay;
  let computer: Computer;
  let holder: Awaited<ReturnType<typeof startDaemon>>;
  let answers = true;
  const record = (): SessionLeaseRecord => ({
    hostId: 'h', pid: process.pid, host: { kind: 'daemon', port: holder.port, ownerPid: 1 }, since: '', heartbeatAt: '', runnerGroups: [],
  });

  beforeEach(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    answers = true;
    relay = await TestRelay.start();
    holder = await startDaemon();
    holder.listen();
    computer = await startComputer(relay, {
      holder: ({ sessionId }) => (sessionId === 'theirs' ? record() : null),
      token: () => holder.token,
      probe: async () => (answers ? { kind: 'daemon', identity: { pid: process.pid, contract: DAEMON_CONTRACT } } : { kind: 'unreachable' }),
    });
  });
  afterEach(async () => {
    await computer.stopAll();
    await holder.close();
    await relay.stop();
    vi.restoreAllMocks();
  });

  it('is answered and streamed by that daemon, and any other by this one', async () => {
    const phone = await computer.pairedPhone();
    expect((await phone.call('POST', `/api/approvals/theirs/a1?${AT}`, { granted: true })).status).toBe(200);
    expect(holder.session.resolveApproval).toHaveBeenCalledWith('a1', true);
    expect((await phone.call('POST', `/api/approvals/mine/a2?${AT}`, { granted: true })).status).toBe(200);
    expect(computer.session.resolveApproval).toHaveBeenCalledWith('a2', true);

    const stream = phone.follow(`/ws/session/theirs?${AT}`);
    await until(() => stream.frames.length > 0, 'the stream');
    expect(holder.sockets.get('theirs')).toHaveLength(1);
    expect(computer.sockets.get('theirs')).toBeUndefined();
  });

  // That daemon takes the link for a local caller, so only the link's own judgement keeps a phone to its rules there.
  it('is still held to what a phone may do', async () => {
    const phone = await computer.pairedPhone();
    const refused = await phone.call('PATCH', '/api/settings', { sessionId: 'theirs', workspace: PROJECT, env: { OPENAI_API_KEY: 'sk-x' } });
    expect(refused.status).toBe(403);
    expect(holder.requests).toEqual([]);
  });

  it('is asked for nothing in a folder that is no project of this computer', async () => {
    const phone = await computer.pairedPhone();
    const elsewhere = `workspace=${encodeURIComponent(join(PROJECT, 'elsewhere'))}`;
    for (const [method, path, body] of [
      ['GET', `/api/sessions/theirs?${elsewhere}`], ['GET', '/api/sessions/theirs'], ['GET', `/api/sessions/theirs?${AT}&${elsewhere}`],
      ['POST', `/api/plans/theirs/converse/message?${AT}`, { message: 'x', workspace: join(PROJECT, 'elsewhere') }],
      ['PATCH', '/api/settings', { sessionId: 'theirs', workspace: join(PROJECT, 'elsewhere'), run: { autorun: true } }],
    ] as const) expect((await phone.call(method, path, body)).status, path).toBe(403);
    for (const path of ['/ws/session/theirs', `/ws/session/theirs?${elsewhere}`, `/ws/session/theirs?${AT}&${elsewhere}`, `/ws/session/theirs/child/c1?${elsewhere}`]) {
      const stream = phone.follow(path);
      await until(() => stream.closed !== undefined, 'the close');
      expect(stream.closed?.code, path).toBe('refused');
    }
    expect([...holder.requests, ...holder.local, ...computer.requests]).toEqual([]);
  });

  // The link must read a body as that daemon will: what it cannot read, it cannot judge.
  it('is refused a body the link reads in another way than that daemon', async () => {
    const own = globalDataDir();
    computer.pool.isProject.mockReturnValue(true);
    const planning = vi.fn(async () => undefined);
    Object.assign(holder.pool, { startUnattendedPlanning: planning, workspacesHeld: () => [] });
    const phone = await computer.pairedPhone();
    const start = (body: string) => phone.call('POST', `/api/plans/theirs/start?${AT}`, body);
    mkdirSync(own, { recursive: true });

    const naming = JSON.stringify({ goal: 'x', workspace: own });
    expect((await start(naming)).status).toBe(403);
    expect((await start(`\uFEFF${naming}`)).status).toBe(403);
    for (const body of [`\uFEFF\uFEFF${naming}`, `${naming}}`, `[${naming}]`, '"x"', 'null']) {
      expect(await start(body)).toEqual({ status: 400, body: { error: 'The request body must be a JSON object.' } });
    }
    expect(planning).not.toHaveBeenCalled();
    expect(holder.requests).toEqual([]);
  });

  // That daemon opens the name as it is given, and the system follows the link before it goes up from it.
  it('is refused a folder whose name goes up from a link', async () => {
    computer.pool.isProject.mockReturnValue(true);
    const planning = vi.fn(async () => undefined);
    for (const { pool } of [holder, computer]) Object.assign(pool, { startUnattendedPlanning: planning, workspacesHeld: () => [] });
    const inside = join(globalDataDir(), 'e2e');
    mkdirSync(inside, { recursive: true });
    const work = mkdtempSync(join(tmpdir(), 'ordewell-doors-'));
    try {
      symlinkSync(inside, join(work, 'x'), 'junction');
      const workspace = `${work}/x/..`;
      const phone = await computer.pairedPhone();
      for (const id of ['mine', 'theirs']) {
        expect((await phone.call('POST', `/api/plans/${id}/start?${AT}`, { goal: 'x', workspace })).status, id).toBe(403);
        expect((await phone.call('GET', `/api/approvals/${id}?workspace=${encodeURIComponent(workspace)}`)).status, id).toBe(403);
        const stream = phone.follow(`/ws/session/${id}?workspace=${encodeURIComponent(workspace)}`);
        await until(() => stream.closed !== undefined, 'the close');
        expect(stream.closed?.code, id).toBe('refused');
      }
      expect(planning).not.toHaveBeenCalled();
      expect(holder.requests).toEqual([]);
    } finally {
      removeDir(work);
    }
  });

  it('is unavailable, not answered from here, while that daemon does not answer', async () => {
    answers = false;
    const phone = await computer.pairedPhone();
    expect(await phone.ask('GET', `/api/approvals/theirs?${AT}`)).toEqual({ closed: 'unavailable' });
    const stream = phone.follow(`/ws/session/theirs?${AT}`);
    await until(() => stream.closed !== undefined, 'the close');
    expect(stream.closed?.code).toBe('unavailable');
    expect(computer.requests).toEqual([]);
  });

  it('is unavailable when that daemon goes between its answer and the call', async () => {
    const phone = await computer.pairedPhone();
    await phone.call('GET', `/api/approvals/theirs?${AT}`);
    await holder.close();
    expect(await phone.ask('GET', `/api/approvals/theirs?${AT}`)).toEqual({ closed: 'unavailable' });
  });
});
