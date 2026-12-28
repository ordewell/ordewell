import { env } from 'cloudflare:workers';
import { createExecutionContext, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import vectors from '../../protocol/vectors/code.json';
import worker from '../src/index';
import { decodeCodeRequest, toBase64url } from '../src/codec';
import { deskOf, type CodeDesk } from '../src/codeDesk';
import { HOST, freshAddress } from './helpers';

const [{ address: ADDRESS, sealed: SEALED }] = vectors.sealed;
const fresh = () => toBase64url(crypto.getRandomValues(new Uint8Array(32)));

/** A request to `/v1/code`. The clients are of one address each unless a test says otherwise. */
function ask(body: unknown, { from = freshAddress(), bindings = {}, method = 'POST', headers = {} }: {
  from?: string; bindings?: Partial<Env>; method?: string; headers?: Record<string, string>;
} = {}): Promise<Response> {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return worker.fetch(new Request(`https://${HOST}/v1/code`, {
    method, headers: { 'CF-Connecting-IP': from, ...headers }, ...(method === 'POST' ? { body: text } : {}),
  }), { ...env, ...bindings }, createExecutionContext());
}
const leave = (address: string, from?: string, sealed = SEALED) => ask({ type: 'code.leave', address, sealed }, { from });
const take = (address: string, from?: string) => ask({ type: 'code.take', address }, { from });
const reason = (response: Response) => `${response.status} ${response.headers.get('Ordewell-Relay-Refusal')}`;

/** Each test has a desk of its own: what one leaves or uses up would be another's. */
afterEach(async () => {
  vi.useRealTimers();
  await runInDurableObject(deskOf(env), async (_desk: CodeDesk, state) => { await state.storage.deleteAll(); });
  await evictDurableObject(deskOf(env));
});

/** A clock the desk goes by; the tests move it rather than wait. */
function clock(): (seconds: number) => void {
  vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
  return (seconds) => { vi.setSystemTime(Date.now() + seconds * 1000); };
}

describe('the shared vectors', () => {
  it.each(vectors.requests.valid.map((v) => [v.name, v] as const))('%s: decodes', (_name, v) => {
    expect(decodeCodeRequest(v.json)).toEqual({ ok: true, value: v.decoded });
  });

  it.each(vectors.requests.invalid.map((v) => [v.name, v] as const))('refuses %s', (_name, v) => {
    expect(decodeCodeRequest(v.json)).toMatchObject({ ok: false, error: v.error });
  });
});

describe('a sealed invite', () => {
  it('is left by the computer and taken by the phone, as often as it asks', async () => {
    expect((await leave(ADDRESS)).status).toBe(204);
    for (let i = 0; i < 2; i++) {
      const taken = await take(ADDRESS);
      expect(taken.status).toBe(200);
      expect(await taken.json()).toEqual({ type: 'code.sealed', sealed: SEALED });
    }
  });

  it('is there for five minutes and no longer', async () => {
    const pass = clock();
    await leave(ADDRESS);
    pass(299);
    expect((await take(ADDRESS)).status).toBe(200);
    pass(1);
    expect(reason(await take(ADDRESS))).toBe('404 no-code');
  });

  it('leaves nothing stored once it is over, though nobody asks again', async () => {
    const pass = clock();
    await leave(ADDRESS);
    pass(301);
    expect(await runDurableObjectAlarm(deskOf(env))).toBe(true);
    await runInDurableObject(deskOf(env), async (_desk: CodeDesk, state) => {
      expect([...state.storage.kv.list()]).toEqual([]);
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it('is not lost to an alarm set for one left before it', async () => {
    const pass = clock();
    await leave(fresh());
    pass(200);
    await leave(ADDRESS);
    pass(101);
    await runDurableObjectAlarm(deskOf(env));
    expect((await take(ADDRESS)).status).toBe(200);
    await runInDurableObject(deskOf(env), async (_desk: CodeDesk, state) => { expect(await state.storage.getAlarm()).not.toBeNull(); });
  });

  it('outlives the sleep of the object that holds it', async () => {
    await leave(ADDRESS);
    await evictDurableObject(deskOf(env));
    expect((await take(ADDRESS)).status).toBe(200);
  });

  it('is not replaced by whoever comes later, even one who knows the code', async () => {
    await leave(ADDRESS);
    expect(reason(await leave(ADDRESS, undefined, vectors.sealed[1].sealed))).toBe('409 code-taken');
    expect(await (await take(ADDRESS)).json()).toEqual({ type: 'code.sealed', sealed: SEALED });
  });

  it('is told apart from nothing: a code never made and one that has expired get the same answer, byte for byte', async () => {
    const pass = clock();
    await leave(ADDRESS);
    pass(301);
    const whole = async (response: Response) => [response.status, [...response.headers], await response.text()];
    expect(await whole(await take(ADDRESS))).toEqual(await whole(await take(fresh())));
  });
});

describe('the front Worker, asked for a code', () => {
  it('takes a POST to one path and nothing else', async () => {
    expect(reason(await ask('', { method: 'GET' }))).toBe('404 not-found');
    expect((await worker.fetch(new Request(`https://${HOST}/v1/code/${ADDRESS}`, { method: 'POST', body: '{}' }), env, createExecutionContext())).status).toBe(404);
  });

  it('refuses a body it cannot read, or one too long, before it asks the desk', async () => {
    const bindings = { CODE_DESK: { getByName: () => { throw new Error('asked'); } } as unknown as Env['CODE_DESK'] };
    const good = JSON.stringify({ type: 'code.take', address: ADDRESS });
    expect(reason(await ask(good, { bindings }))).toBe('503 unavailable');
    expect(reason(await ask('nonsense', { bindings }))).toBe('400 bad-body');
    expect(reason(await ask(good + ' '.repeat(4096), { bindings }))).toBe('400 bad-body');
  });

  it('is stopped by the switch, as connects are', async () => {
    expect(reason(await ask({ type: 'code.take', address: ADDRESS }, { bindings: { RELAY_STOP: '1' } }))).toBe('503 stopped');
  });
});

describe("the desk's limits", () => {
  /** What `count` asks one after another got, by answer. */
  async function tally(count: number, one: (i: number) => Promise<Response>): Promise<Record<string, number>> {
    const seen: Record<string, number> = {};
    for (let i = 0; i < count; i++) {
      const response = await one(i);
      const answer = response.ok ? String(response.status) : reason(response);
      seen[answer] = (seen[answer] ?? 0) + 1;
    }
    return seen;
  }

  it('lets one address leave 10 codes, then 2 a minute, and no sleep makes that whole', async () => {
    const pass = clock();
    const from = freshAddress();
    expect(await tally(12, () => leave(fresh(), from))).toEqual({ 204: 10, '429 address-limit': 2 });
    await evictDurableObject(deskOf(env));
    expect(reason(await leave(fresh(), from))).toBe('429 address-limit');
    expect((await leave(fresh())).status).toBe(204);
    pass(31);
    expect(await tally(2, () => leave(fresh(), from))).toEqual({ 204: 1, '429 address-limit': 1 });
  });

  it('lets everyone together leave 100, then 20 a minute, so what is stored is bounded', async () => {
    const pass = clock();
    expect(await tally(105, () => leave(fresh()))).toEqual({ 204: 100, '429 code-limit': 5 });
    pass(3.1);
    expect(await tally(2, () => leave(fresh()))).toEqual({ 204: 1, '429 code-limit': 1 });
  });

  it('takes nothing from everyone for a code that already waits', async () => {
    clock();
    await leave(ADDRESS);
    expect(await tally(120, () => leave(ADDRESS))).toEqual({ '409 code-taken': 120 });
    expect(await tally(100, () => leave(fresh()))).toEqual({ 204: 99, '429 code-limit': 1 });
  });

  it('still counts it for the address that asks: 10, then 2 a minute', async () => {
    const pass = clock();
    const from = freshAddress();
    await leave(ADDRESS);
    expect(await tally(12, () => leave(ADDRESS, from))).toEqual({ '409 code-taken': 10, '429 address-limit': 2 });
    expect(reason(await leave(fresh(), from))).toBe('429 address-limit');
    pass(31);
    expect(await tally(2, () => leave(ADDRESS, from))).toEqual({ '409 code-taken': 1, '429 address-limit': 1 });
  });

  it('stores no address for it, so the record stays as small as the limit on everyone keeps it', async () => {
    clock();
    const from = freshAddress();
    await leave(ADDRESS);
    expect(await tally(20, () => leave(ADDRESS))).toEqual({ '409 code-taken': 20 });
    expect((await leave(ADDRESS, from)).status).toBe(409);
    expect((await leave(fresh(), from)).status).toBe(204);
    await runInDurableObject(deskOf(env), async (_desk: CodeDesk, state) => {
      const { by } = state.storage.kv.get<{ by: Record<string, { left: number }> }>('kept')!;
      expect(Object.keys(by)).toHaveLength(2);
      // The one refused before it left a code has both counted.
      expect(by[from].left).toBe(8);
    });
  });

  it('does not tell a code that waits from one that does not while everyone has nothing left', async () => {
    clock();
    await leave(ADDRESS);
    await tally(99, () => leave(fresh()));
    expect(reason(await leave(fresh()))).toBe('429 code-limit');
    expect(reason(await leave(ADDRESS))).toBe('429 code-limit');
  });

  it('counts a right code as it does a wrong one: 10 for an address, then one a second', async () => {
    const pass = clock();
    const from = freshAddress();
    await leave(ADDRESS);
    expect(await tally(10, () => take(fresh(), from))).toEqual({ '404 no-code': 10 });
    // The right one past the limit is refused like any other, or a guess would show.
    expect(reason(await take(ADDRESS, from))).toBe('429 address-limit');
    expect((await take(ADDRESS)).status).toBe(200);
    pass(1.1);
    expect((await take(ADDRESS, from)).status).toBe(200);
  });

  it('counts an IPv6 site as one address', async () => {
    clock();
    expect(await tally(11, (i) => take(fresh(), `2001:db8:7:${i.toString(16)}::1`))).toEqual({ '404 no-code': 10, '429 address-limit': 1 });
  });

  it('answers 200 asks of everyone at once, then 20 a second', async () => {
    const pass = clock();
    await leave(ADDRESS);
    expect(await tally(203, () => take(fresh()))).toEqual({ '404 no-code': 200, '429 code-limit': 3 });
    expect(reason(await take(ADDRESS))).toBe('429 code-limit');
    pass(0.06);
    expect((await take(ADDRESS)).status).toBe(200);
  });

  it('writes nothing for a code that is asked for, however often', async () => {
    await tally(5, () => take(fresh()));
    await runInDurableObject(deskOf(env), async (_desk: CodeDesk, state) => { expect([...state.storage.kv.list()]).toEqual([]); });
  });
});
