import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import type { WebSocket } from 'ws';
import { E2eStore, type MachineIdentity } from '@ordewell/core';
import { removeDir } from '@ordewell/core/testing';
import { attachWsHandler, createApp } from '../../app';
import { createRequestListener } from '../../nodeAdapter';
import { isPhoneOrigin } from '../../security/phoneOrigin';
import type { OrchestratorPool } from '../../pool/orchestratorPool';
import { Doors, type DoorProbes } from '../doors';
import { phoneConnection } from '../phoneConnection';
import { Phones } from '../phones';
import { RelayLink } from '../relayLink';
import { TestPhone, until } from './testPhone';
import { TestRelay } from './testRelay';

const TOKEN = 'the-daemons-token';
/** A folder this computer has sessions in. */
export const PROJECT = tmpdir();
/** As a request's query names it. */
export const AT = `workspace=${encodeURIComponent(PROJECT)}`;

/** As much of the pool as the routes and the socket these tests reach. `sockets` are those following a session, by its id. */
function fakePool() {
  const sockets = new Map<string, WebSocket[]>();
  const session = {
    resolveApproval: vi.fn().mockReturnValue(true),
    outstandingApprovals: vi.fn().mockReturnValue([]),
    approvedScopes: vi.fn().mockReturnValue([]),
  };
  const pool = {
    hasSession: vi.fn().mockReturnValue(true),
    session: vi.fn().mockReturnValue(session),
    live: vi.fn().mockReturnValue(session),
    getSettings: vi.fn().mockReturnValue({ autorun: false }),
    discoverPlannerCatalogs: vi.fn(async () => undefined),
    updateRunSettings: vi.fn(),
    writeSettings: vi.fn(async () => ({})),
    subscribe: vi.fn((id: string, ws: WebSocket, _workspace?: string, _machine?: MachineIdentity) => { sockets.set(id, [...(sockets.get(id) ?? []), ws]); }),
    meter: vi.fn((_ws: WebSocket) => undefined),
    unsubscribe: vi.fn((id: string, ws: WebSocket, _workspace?: string, _machine?: MachineIdentity) => { sockets.set(id, (sockets.get(id) ?? []).filter((one) => one !== ws)); }),
    runSnapshot: vi.fn().mockReturnValue(null),
    plannerCompaction: vi.fn().mockReturnValue(undefined),
    plannerDetection: () => undefined,
    workLive: vi.fn().mockReturnValue(false),
    runLive: vi.fn().mockReturnValue(false),
    recordUserAction: vi.fn(),
    isProject: vi.fn((folder: string) => folder === PROJECT),
    projects: vi.fn(() => [{ path: PROJECT, lastUsedAt: '2026-01-01T00:00:00.000Z' }]),
    startOnce: vi.fn(async (_id: string, _workspace: string, start: () => Promise<unknown>) => start()),
    startPlanning: vi.fn(async () => ({ tasks: [], runners: [], conversationHistory: [] })),
  };
  return { pool, sockets, session };
}

export type Computer = Awaited<ReturnType<typeof startComputer>>;

/** One daemon's server, as `runDaemon` wires it, over a pool the test controls. */
export async function startDaemon() {
  const fake = fakePool();
  const stop = vi.fn();
  const server: Server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const admission = { port, token: TOKEN, tokenFile: 'token' };
  /** Every request line the server took, for a test that asks what reached it. */
  const requests: string[] = [];
  /** The same for every request and upgrade the daemon took for a local caller's. */
  const local: string[] = [];
  server.on('request', (request) => {
    requests.push(`${request.method} ${request.url}`);
    if (!isPhoneOrigin(request)) local.push(`${request.method} ${request.url}`);
  });
  server.on('upgrade', (request) => { if (!isPhoneOrigin(request)) local.push(`UPGRADE ${request.url}`); });
  /** Each request's own promise, settled once it was dealt with, also for a client that did not wait. */
  const dealtWith: Promise<void>[] = [];
  const listen = (phones?: Phones) => {
    const answer = createRequestListener(createApp(fake.pool as unknown as OrchestratorPool, admission, undefined, undefined, stop, phones), admission);
    server.on('request', (request, response) => { dealtWith.push(answer(request, response)); });
    attachWsHandler(server, fake.pool as unknown as OrchestratorPool, admission);
  };
  const close = () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
  return { ...fake, server, port, token: TOKEN, requests, local, dealtWith, stop, listen, close };
}

/** A computer: its files, a daemon and that daemon's link to `relay`, which connects once a phone is paired or invited. */
export async function startComputer(relay: TestRelay, probes?: DoorProbes) {
  const home = mkdtempSync(join(tmpdir(), 'ordewell-link-'));
  const store = new E2eStore(join(home, 'e2e'));
  const daemon = await startDaemon();
  const doors = new Doors({ port: daemon.port, token: daemon.token, connect: () => phoneConnection(daemon.server) }, probes);
  const link = new RelayLink({ relay: relay.url, store, doors, isProject: (folder) => daemon.pool.isProject(folder) });
  const phones = new Phones({ relay: relay.url, store, changed: () => link.look() });
  daemon.listen(phones);
  link.start();

  /** A phone paired as a person pairs one, and connected. */
  const pairedPhone = async (name?: string) => {
    const phone = new TestPhone();
    const before = store.phones().length;
    await phone.pair(phones.pair().uri, name);
    await until(() => store.phones().length > before, 'the phone to be listed');
    await phone.connect();
    return phone;
  };
  const stop = async () => {
    await link.stop();
    await daemon.close();
    await removeDir(home);
  };
  return { ...daemon, store, link, phones, pairedPhone, stopAll: stop };
}
