import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { bearerHeaderValue } from '@ordewell/core';
import { removeDir } from '@ordewell/core/testing';
import { LastActive } from '../active';
import { startComputer, type Computer } from './linkHarness';
import { TestRelay } from './testRelay';

/* Desktop and the TUI say somebody is at the computer (ADR-0088, "Silence while you are here"). */

const PATH = '/api/server/active';
let relay: TestRelay;
let computer: Computer;
beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  relay = await TestRelay.start();
  computer = await startComputer(relay);
});
afterEach(async () => { await computer.stopAll(); await relay.stop(); vi.restoreAllMocks(); });

const say = async () => {
  const response = await fetch(`http://127.0.0.1:${computer.port}${PATH}`, { method: 'POST', headers: { authorization: bearerHeaderValue(computer.token) } });
  return { status: response.status, body: await response.json() as unknown };
};

it('is kept for every daemon to read, once there is a phone to keep quiet for', async () => {
  expect(await say()).toEqual({ status: 200, body: { ok: true } });
  expect(computer.phones.lastActive(Date.now())).toBeUndefined();

  await computer.pairedPhone();
  const before = Date.now();
  expect(await say()).toEqual({ status: 200, body: { ok: true } });
  const { v, at } = JSON.parse(readFileSync(join(computer.store.dir, 'active.json'), 'utf8')) as { v: number; at: string };
  expect(v).toBe(1);
  expect(Date.parse(at)).toBeGreaterThanOrEqual(before);
  expect(computer.phones.lastActive(Date.now())).toBe(Date.parse(at));
});

it('is not a phone\'s to say', async () => {
  const phone = await computer.pairedPhone();
  expect((await phone.call('POST', PATH)).status).toBe(403);
  expect(computer.phones.lastActive(Date.now())).toBeUndefined();
});

it.each(['', '{', '{"v":2,"at":"2026-01-01T00:00:00Z"}', '{"v":1,"at":"soon"}', '{"v":1,"at":"2031-01-01T00:00:00Z"}'])('counts %j as nobody', async (text) => {
  const dir = mkdtempSync(join(tmpdir(), 'ordewell-active-'));
  writeFileSync(join(dir, 'active.json'), text);
  expect(new LastActive(dir).at(Date.parse('2030-01-01T00:00:00Z'))).toBeUndefined();
  await removeDir(dir);
});
