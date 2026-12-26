/** An honest long day against the budgets as they are (src/limits.ts, `DAY`). In a file of its own, since it sends 121,000 frames. */
import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';
import { fromBase64url } from '../src/codec';
import type { RelayRoom } from '../src/room';
import { freshAddress, identity, open } from './helpers';

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it('one person whose two phones watch four tasks stream for four hours is within every budget, and the relay asks less than before it had them', async () => {
  const start = (Math.floor(Date.now() / 86_400_000) + 2) * 86_400_000 + 8 * 3_600_000;
  // Not a spy, which would remember each of the millions of times it is asked.
  vi.useFakeTimers({ toFake: ['Date'], now: start });
  const home = freshAddress();
  const signer = await identity();
  const phone = await identity();
  const computer = await open({ signer, role: 'computer', room: signer.key, from: home });
  await computer.nextControl();
  computer.sendControl({ type: 'allow', phone: phone.key });
  await open({ signer: phone, role: 'phone', room: signer.key, from: home });
  const meterOf = (name: string) => env.ADDRESS_METER.getByName(name);
  // A minute of it: the computer's frames to each phone (relay/README.md, "What an attacker can cost").
  const perMinute = 2 * 1011;

  // Three hours of it have gone by, as they are counted: the last is sent.
  for (let i = 0; i < 180; i++) {
    vi.setSystemTime(start + i * 60_000);
    expect(await meterOf(home).takeFrames(perMinute)).toBe(true);
  }
  const { asked, writes, open: stillOpen } = await runInDurableObject(env.ROOM.getByName(signer.key), async (instance: RelayRoom, state) => {
    const held = instance as unknown as { env: Env; today: { used: number } };
    held.today.used += 180 * perMinute;
    let asked = 0;
    held.env = { ...held.env, ADDRESS_METER: { getByName: (name: string) => { asked += 1; return meterOf(name); } } as unknown as Env['ADDRESS_METER'] };
    const put = vi.spyOn(state.storage.kv, 'put');
    const socket = state.getWebSockets('daemon')[0];
    const frame = new Uint8Array(34);
    frame[0] = 0x01;
    frame.set(fromBase64url(signer.key) as Uint8Array, 1);
    for (let minute = 181; minute <= 240; minute++) {
      vi.setSystemTime(start + minute * 60_000);
      for (let i = 0; i < perMinute; i++) await instance.webSocketMessage(socket, frame.buffer);
    }
    return { asked, writes: put.mock.calls.length, open: socket.readyState === WebSocket.OPEN };
  });

  expect(stillOpen).toBe(true);
  // Once in 512 frames until 2026-12-25: 236 times an hour.
  expect(asked).toBeLessThan((60 * perMinute) / 512 / 3);
  expect(writes).toBe(0);
  // They look at it a hundred times more, and the neighbours are let in after them.
  for (let i = 0; i < 100; i++) expect(await meterOf(home).enter(188)).toBe(true);
  const neighbour = await identity();
  await open({ signer: neighbour, role: 'computer', room: neighbour.key, from: home });
});
