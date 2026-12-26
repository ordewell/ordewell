/** The push endpoint (ADR-0088, "Push"), held to protocol/vectors/push.json. */
import { env } from 'cloudflare:workers';
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import vectors from '../../protocol/vectors/push.json';
import { signingString, toBase64url, type Auth, type PushEnvironment } from '../src/codec';
import { REFUSAL_HEADER } from '../src/counts';
import { pushDeskOf, type PushDesk } from '../src/pushDesk';
import { Apple } from './apple';
import { HOST, freshAddress, freshNonce, identity, nowSeconds, request, type Identity } from './helpers';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Cloudflare's binding counts late and may let everybody through. */
const yes = { limit: () => Promise.resolve({ success: true }) };
const unfiltered = { ADDRESS_LIMITER: yes, SITE_LIMITER: yes } as Partial<Env>;
const NO_KEYS = { APNS_KEY: '', APNS_SANDBOX_KEY: '' };

let apple: Apple;
// Each test has days of its own: what one uses of the relay's would be another's.
let days = 0;
beforeEach(() => {
  vi.useFakeTimers({ now: (Math.floor(Date.now() / DAY) + 200 * ++days) * DAY + 12 * HOUR, toFake: ['Date'] });
  apple = new Apple();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await runInDurableObject(pushDeskOf(env), async (_desk: PushDesk, state) => { await state.storage.deleteAll(); });
  await evictDurableObject(pushDeskOf(env));
  vi.useRealTimers();
});
const pass = (ms: number) => void vi.setSystemTime(Date.now() + ms);

type Action = 'push.register' | 'push.send' | 'push.unregister';
interface Options { from?: string; ts?: number; nonce?: string; env?: Partial<Env>; ctx?: ExecutionContext }
interface Signed { path: string; header: string; body: string }

async function signed(who: Identity, body: { type: Action } & Record<string, unknown>, { ts = nowSeconds(), nonce = freshNonce() }: Options = {}): Promise<Signed> {
  const json = JSON.stringify(body);
  const digest = toBase64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(json))));
  const auth: Omit<Auth, 'sig'> = { action: body.type, role: body.type === 'push.send' ? 'computer' : 'phone', key: who.key, ts, nonce, body: digest };
  const sig = await who.sign(signingString(auth, HOST));
  return {
    path: `/v1/${body.type.replace('.', '/')}`,
    header: `v=1; action=${auth.action}; role=${auth.role}; key=${who.key}; ts=${ts}; nonce=${nonce}; body=${digest}; sig=${sig}`,
    body: json,
  };
}
const post = ({ path, header, body }: Signed, { from, env: bindings, ctx }: Options = {}) =>
  request({ method: 'POST', upgrade: false, path, header, body, from, ctx, env: { ...unfiltered, ...bindings } });

const CIPHERTEXT = vectors.apple.requests[0].send.ciphertext;
const deviceToken = () => [...crypto.getRandomValues(new Uint8Array(32))].map((byte) => byte.toString(16).padStart(2, '0')).join('');

const register = async (phone: Identity, token = deviceToken(), options: Options & { environment?: PushEnvironment } = {}) =>
  post(await signed(phone, { type: 'push.register', token, environment: options.environment ?? 'production' }, options), options);
const send = async (computer: Identity, credential: string, options: Options = {}) =>
  post(await signed(computer, { type: 'push.send', credential, ciphertext: CIPHERTEXT }, options), options);
const unregister = async (phone: Identity, credential: string, options: Options = {}) =>
  post(await signed(phone, { type: 'push.unregister', credential }, options), options);

/** A credential, given to a phone. */
async function credentialOf(phone: Identity, token?: string, options?: Options & { environment?: PushEnvironment }): Promise<string> {
  const response = await register(phone, token, options);
  expect(response.status).toBe(200);
  return ((await response.json()) as { credential: string }).credential;
}
const answer = (response: Response) => {
  const reason = response.headers.get(REFUSAL_HEADER);
  return reason ? `${response.status} ${reason}` : String(response.status);
};
const wait = (response: Response) => Number(response.headers.get('Retry-After'));

/** Runs with other Apple keys at the desk and at the front Worker than the tests' own. */
async function withSettings(settings: Partial<Env>, run: (bindings: Partial<Env>) => Promise<void>): Promise<void> {
  await runInDurableObject(pushDeskOf(env), (desk: PushDesk) => {
    const own = desk as unknown as { env: Env };
    own.env = { ...env, ...settings };
  });
  await run(settings);
  await evictDurableObject(pushDeskOf(env));
}
const stored = () => runInDurableObject(pushDeskOf(env), (_desk: PushDesk, state) =>
  JSON.stringify([
    ...['credentials', 'registrations'].map((table) => state.storage.sql.exec(`SELECT * FROM ${table}`).toArray()),
    [...state.storage.kv.list()],
  ]));
const held = () => runInDurableObject(pushDeskOf(env), (_desk: PushDesk, state) => Number(state.storage.sql.exec('SELECT count(*) AS n FROM credentials').one().n));

describe('the signed requests of the shared vectors', () => {
  const unasked = { getByName: () => { throw new Error('asked'); } } as unknown as Env['PUSH_DESK'];
  const at = async (v: { now: number; path: string; header: string; body: string }, bindings: Partial<Env> = {}) => {
    vi.setSystemTime(v.now * 1000);
    return request({ method: 'POST', upgrade: false, path: v.path, header: v.header, body: v.body, env: { ...unfiltered, ...bindings } });
  };

  it('are taken: a phone registers and takes back, and a computer is told what a stranger is until it is given the credential', async () => {
    const [registers, sends, takesBack] = vectors.requests;
    const given = await at(registers);
    expect(given.status).toBe(200);
    expect(given.headers.get('Cache-Control')).toBe('no-store');
    expect(await given.json()).toEqual({ type: 'push.credential', credential: expect.stringMatching(/^pc1_[A-Za-z0-9_-]{43}$/) as string });
    expect(answer(await at(sends))).toBe('410 no-credential');
    expect(answer(await at(takesBack))).toBe('204');
  });

  it.each(vectors.refused.map((v) => [v.name, v] as const))('refuses %s, and asks no object', async (_name, v) => {
    const response = await at(v, v.reason === 'bad-body' ? { PUSH_DESK: unasked } : { PUSH_DESK: unasked, ADDRESS_METER: unasked } as unknown as Partial<Env>);
    expect(answer(response)).toBe(`${v.status} ${v.reason}`);
    expect(apple.asked).toEqual([]);
  });

  it('refuses a body that decodes to too much ciphertext', async () => {
    const body = { type: 'push.send' as const, credential: 'pc1_'.padEnd(47, 'A'), ciphertext: toBase64url(new Uint8Array(2049)) };
    expect(answer(await post(await signed(await identity(), body)))).toBe('413 too-large');
  });

  it('refuses a signature from more than a minute ahead, which the desk would remember for too short a time', async () => {
    expect(answer(await register(await identity(), undefined, { ts: nowSeconds() + 62 }))).toBe('401 stale');
  });

  it('takes a POST alone, and no other path', async () => {
    expect(answer(await request({ path: '/v1/push/send', upgrade: false }))).toBe('404 not-found');
    expect(answer(await request({ method: 'POST', path: '/v1/push', upgrade: false }))).toBe('404 not-found');
    expect(answer(await request({ method: 'POST', path: '/v1/push/credential', upgrade: false }))).toBe('404 not-found');
  });
});

describe('the story of the shared vectors', () => {
  it('goes as told', async () => {
    const who = { phone: await identity(), otherPhone: await identity(), computer: await identity(), other: await identity() };
    const devices = { phone: deviceToken(), otherPhone: deviceToken() };
    const credentials: Record<string, string> = { unknown: `pc1_${toBase64url(new Uint8Array(32).fill(9))}` };
    // What each sent last: `again` is of the one who sends it.
    const last = new Map<string, Signed>();
    for (const step of vectors.story as { name: string; by: keyof typeof who; action: Action; gets?: string; credential?: string; again?: boolean; apple?: number; device?: 'phone'; status: number; reason?: string }[]) {
      const body = step.action === 'push.register'
        ? { type: step.action, token: devices[step.device ?? (step.by as 'phone')], environment: 'production' }
        : { type: step.action, credential: credentials[step.credential as string], ...(step.action === 'push.send' ? { ciphertext: CIPHERTEXT } : {}) };
      const asked = step.again ? last.get(step.by) as Signed : await signed(who[step.by], body);
      last.set(step.by, asked);
      apple.says = { status: step.apple ?? 200, reason: 'ServiceUnavailable' };
      const response = await post(asked);
      expect(answer(response), step.name).toBe(step.reason ? `${step.status} ${step.reason}` : String(step.status));
      if (step.gets) credentials[step.gets] = ((await response.json()) as { credential: string }).credential;
    }
  });
});

describe('the switch', () => {
  it.each(vectors.off.map((v) => [v.name, v] as const))('%s', async (_name, v) => {
    const [phone, computer] = [await identity(), await identity()];
    const environment = (v.environment ?? 'production') as PushEnvironment;
    const credential = v.environment ? await credentialOf(phone, undefined, { environment }) : `pc1_${'A'.repeat(43)}`;
    const keys = v.keys as string[];
    await withSettings({ ...(keys.includes('production') ? {} : { APNS_KEY: '' }), ...(keys.includes('sandbox') ? {} : { APNS_SANDBOX_KEY: '' }) }, async (bindings) => {
      const response = v.action === 'push.register' ? await register(phone, undefined, { environment, env: bindings })
        : v.action === 'push.send' ? await send(computer, credential, { env: bindings }) : await unregister(phone, credential, { env: bindings });
      expect(answer(response)).toBe(v.reason ? `${v.status} ${v.reason}` : String(v.status));
      if (v.status === 503) expect(wait(response)).toBe(3600);
      expect(apple.asked).toEqual([]);
    });
  });

  it('is off while a key has no id or no team, before anything about the request is looked at', async () => {
    for (const settings of [NO_KEYS, { APNS_KEY_ID: '', APNS_SANDBOX_KEY_ID: '' }, { APNS_TEAM_ID: ' ' }]) {
      expect(answer(await request({ method: 'POST', upgrade: false, path: '/v1/push/send', header: 'nonsense', env: settings }))).toBe('503 push-off');
    }
  });

  it('turns push off again with the keys in place, and a phone can still take back what it gave', async () => {
    const [phone, computer] = [await identity(), await identity()];
    const credential = await credentialOf(phone);
    await withSettings({ RELAY_PUSH_STOP: 'on' }, async (bindings) => {
      expect(answer(await register(phone, undefined, { env: bindings }))).toBe('503 push-off');
      expect(answer(await send(computer, credential, { env: bindings }))).toBe('503 push-off');
      expect(answer(await unregister(phone, credential, { env: bindings }))).toBe('204');
    });
    expect(answer(await send(computer, credential))).toBe('410 no-credential');
    expect(apple.asked).toEqual([]);
  });

  it('is told apart from the whole relay\'s, which stops all three', async () => {
    const response = await unregister(await identity(), `pc1_${'A'.repeat(43)}`, { env: { RELAY_STOP: '1' } });
    expect(answer(response)).toBe('503 stopped');
    expect(wait(response)).toBe(3600);
  });
});

describe('what Apple is sent', () => {
  it.each(vectors.apple.requests.map((v) => [v.name, v] as const))('%s', async (_name, v) => {
    vi.setSystemTime(v.now * 1000);
    const [phone, computer] = [await identity(), await identity()];
    const credential = await credentialOf(phone, v.registered.token, { environment: v.registered.environment as PushEnvironment });
    expect(answer(await post(await signed(computer, { type: 'push.send', credential, ...v.send })))).toBe('202');
    expect(apple.asked).toHaveLength(1);
    const { url, headers, body } = apple.last;
    expect(url).toBe(v.url);
    expect(Object.fromEntries(Object.entries(headers).filter(([name]) => name.startsWith('apns-')))).toEqual(v.headers);
    expect(body).toBe(v.body);
  });
});

describe('what the computer is told of Apple\'s answer', () => {
  it.each(vectors.apple.answers.map((v) => [`${v.apple.status} ${v.apple.reason ?? ''}`, v] as const))('%s', async (_name, v) => {
    const [phone, computer] = [await identity(), await identity()];
    const credential = await credentialOf(phone);
    apple.says = v.apple;
    const response = await send(computer, credential);
    expect(answer(response)).toBe(v.reason ? `${v.status} ${v.reason}` : String(v.status));
    if (v.status === 429 || v.status === 503) expect(wait(response)).toBe(60);
    expect(await held()).toBe(v.forgets ? 0 : 1);
  });

  it('is 503 when Apple cannot be reached, says no JSON, or does not answer in ten seconds', async () => {
    const [phone, computer] = [await identity(), await identity()];
    const credential = await credentialOf(phone);
    const waits = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => AbortSignal.abort(new DOMException('', 'TimeoutError')));
    expect(answer(await send(computer, credential))).toBe('503 apple');
    expect(waits).toHaveBeenCalledWith(10_000);
    waits.mockRestore();
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(() => Promise.reject(new TypeError('Network connection lost.')));
    expect(answer(await send(computer, credential))).toBe('503 apple');
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(() => Promise.resolve(new Response('<html>', { status: 502 })));
    expect(answer(await send(computer, credential))).toBe('503 apple');
    expect(await held()).toBe(1);
  });
});

/** What `first` got from Apple, which answers it only once each of `others` was answered. */
async function whileAsked(first: () => Promise<Response>, others: () => Promise<Response>[]): Promise<{ first: string; others: string[] }> {
  let meanwhile: string[] = [];
  apple.meanwhile = async () => {
    apple.meanwhile = async () => undefined;
    meanwhile = (await Promise.all(others())).map(answer);
  };
  return { first: answer(await first()), others: meanwhile };
}

describe('two at once', () => {
  it('own a credential once: a thief and its computer that send together are told apart', async () => {
    const [phone, computer, thief] = [await identity(), await identity(), await identity()];
    const credential = await credentialOf(phone);
    const both = [computer, thief, computer, thief];
    const answers = (await Promise.all(both.map((who) => send(who, credential)))).map(answer);
    // The owner's other one may come while Apple is asked for the first.
    const owner = answers.indexOf('202') % 2;
    expect(answers.filter((_, i) => i % 2 !== owner)).toEqual(['410 no-credential', '410 no-credential']);
    expect(answers.filter((_, i) => i % 2 === owner)).not.toContain('410 no-credential');
    expect(apple.asked).toHaveLength(answers.filter((one) => one === '202').length);
    expect([answer(await send(computer, credential)), answer(await send(thief, credential))].sort()).toEqual(['202', '410 no-credential']);
  });

  it('are taken once when they are the same request', async () => {
    const [phone, computer] = [await identity(), await identity()];
    const credential = await credentialOf(phone);
    const once = await signed(computer, { type: 'push.send', credential, ciphertext: CIPHERTEXT });
    expect((await Promise.all([post(once), post(once), post(once)])).map(answer).sort()).toEqual(['202', '401 replayed', '401 replayed']);
    const registers = await signed(phone, { type: 'push.register', token: deviceToken(), environment: 'production' });
    expect((await Promise.all([post(registers), post(registers)])).map(answer).sort()).toEqual(['200', '401 replayed']);
  });

  it('get no more than the credential has, however many come together', async () => {
    const [phone, computer] = [await identity(), await identity()];
    const credential = await credentialOf(phone);
    expect(answer(await send(computer, credential))).toBe('202');
    const answers = (await Promise.all(Array.from({ length: 25 }, () => send(computer, credential)))).map(answer);
    expect(answers.filter((one) => one === '202')).toHaveLength(9);
    expect(answers.filter((one) => one === '429 push-limit')).toHaveLength(16);
    expect(apple.asked).toHaveLength(10);
  });

  it.each([[200, '202'], [410, '410 no-credential'], [500, '503 apple']])('bring back nothing that the phone takes back while Apple thinks, and then says %i', async (status, told) => {
    const [phone, computer] = [await identity(), await identity()];
    const credential = await credentialOf(phone);
    apple.says = { status, reason: 'Unregistered' };
    apple.meanwhile = () => unregister(phone, credential);
    expect(answer(await send(computer, credential))).toBe(told);
    apple.meanwhile = async () => undefined;
    expect(await held()).toBe(0);
    expect(answer(await send(computer, credential))).toBe('410 no-credential');
  });

  it('share the one Apple token, for each of its two services', async () => {
    const [phone, computer] = [await identity(), await identity()];
    const [one, two] = [await credentialOf(phone), await credentialOf(phone, undefined, { environment: 'sandbox' })];
    await Promise.all([send(computer, one), send(computer, one), send(computer, two), send(computer, two)]);
    expect(new Set(apple.asked.map(({ jwt }) => jwt)).size).toBe(2);
  });
});

describe('a credential for which Apple never took a notice', () => {
  it('has one send with Apple at a time, so a made-up device token has it asked once', async () => {
    const [phone, computer] = [await identity(), await identity()];
    const credential = await credentialOf(phone);
    apple.says = { status: 400, reason: 'BadDeviceToken' };
    const got = await whileAsked(() => send(computer, credential), () => Array.from({ length: 9 }, () => send(computer, credential)));
    expect(got).toEqual({ first: '410 no-credential', others: Array(9).fill('429 push-limit') });
    expect(apple.asked).toHaveLength(1);
  });

  it('may send again as soon as Apple has answered, whatever that was, and many at once when it took one', async () => {
    const [phone, computer] = [await identity(), await identity()];
    const credential = await credentialOf(phone);
    const two = () => whileAsked(() => send(computer, credential), () => [send(computer, credential)]);
    for (const [status, reason, told] of [[503, 'ServiceUnavailable', '503 apple'], [429, 'TooManyRequests', '429 push-limit'], [403, 'InvalidProviderToken', '503 apple']] as const) {
      apple.says = { status, reason };
      expect(await two()).toEqual({ first: told, others: ['429 push-limit'] });
    }
    expect(apple.asked).toHaveLength(3);
    apple.says = { status: 200 };
    expect(await two()).toEqual({ first: '202', others: ['429 push-limit'] });
    await evictDurableObject(pushDeskOf(env));
    expect(await two()).toEqual({ first: '202', others: ['202'] });
  });

  it('is held for 15 seconds by a send that nobody finished, which frees no later one when it ends after all', async () => {
    const [phone, computer] = [await identity(), await identity()];
    const credential = await credentialOf(phone);
    const hash = toBase64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(credential))));
    const desk = pushDeskOf(env);
    const one = () => desk.send({ key: computer.key, ts: nowSeconds(), nonce: freshNonce(), from: freshAddress() }, hash);
    const first = await one() as { asking: number };
    pass(14_001);
    const refused = await send(computer, credential);
    expect([answer(refused), wait(refused)]).toEqual(['429 push-limit', 1]);
    pass(999);
    expect(await one()).toMatchObject({ asking: Date.now() + 15_000 });
    await desk.answered(hash, first.asking, false);
    expect(answer(await send(computer, credential))).toBe('429 push-limit');
  });

  it('is not made anew by the mark, when its phone took it back while Apple thought', async () => {
    const [phone, computer] = [await identity(), await identity()];
    const credential = await credentialOf(phone);
    apple.meanwhile = () => unregister(phone, credential);
    expect(answer(await send(computer, credential))).toBe('202');
    expect(await held()).toBe(0);
  });

  it('hears what Apple said though the client hung up: the Worker is held to the end before Apple is asked', async () => {
    const [phone, computer] = [await identity(), await identity()];
    const credential = await credentialOf(phone);
    const kept: Promise<unknown>[] = [];
    const ctx = { waitUntil: (work: Promise<unknown>) => void kept.push(work) } as unknown as ExecutionContext;
    let keptWhenAsked = 0;
    apple.says = { status: 400, reason: 'BadDeviceToken' };
    apple.meanwhile = async () => { keptWhenAsked = kept.length; };
    const response = send(computer, credential, { ctx });
    await vi.waitFor(() => expect(kept).toHaveLength(1));
    await kept[0];
    expect(await held()).toBe(0);
    expect(keptWhenAsked).toBe(1);
    await response;
  });
});

describe('a signature that was used', () => {
  it('is no good again after the object slept, nor when the phone took its credential back meanwhile', async () => {
    const [phone, computer] = [await identity(), await identity()];
    const registers = await signed(phone, { type: 'push.register', token: deviceToken(), environment: 'production' });
    const { credential } = await (await post(registers)).json<{ credential: string }>();
    const sends = await signed(computer, { type: 'push.send', credential, ciphertext: CIPHERTEXT });
    expect(answer(await post(sends))).toBe('202');
    await evictDurableObject(pushDeskOf(env));
    expect(answer(await post(sends))).toBe('401 replayed');
    await unregister(phone, credential);
    expect(answer(await post(registers))).toBe('401 replayed');
  });

  it('is remembered for as long as it could be good, one signed ahead of the clock too', async () => {
    vi.setSystemTime(Math.floor(Date.now() / 1000) * 1000);
    const [phone, computer] = [await identity(), await identity()];
    const registers = await signed(phone, { type: 'push.register', token: deviceToken(), environment: 'production' }, { ts: nowSeconds() + 60 });
    const { credential } = await (await post(registers)).json<{ credential: string }>();
    const sends = await signed(computer, { type: 'push.send', credential, ciphertext: CIPHERTEXT }, { ts: nowSeconds() + 60 });
    expect(answer(await post(sends))).toBe('202');
    pass(120_999);
    // Another of each, which forgets the nonces that are over.
    await credentialOf(phone);
    expect(answer(await send(computer, credential))).toBe('202');
    expect([answer(await post(registers)), answer(await post(sends))]).toEqual(['401 replayed', '401 replayed']);
    pass(1);
    expect([answer(await post(registers)), answer(await post(sends))]).toEqual(['401 stale', '401 stale']);
    await credentialOf(phone);
    await send(computer, credential);
    const kept = await stored();
    expect(kept).not.toContain(/nonce=([^;]+)/.exec(registers.header)?.[1]);
    expect(kept).not.toContain(/nonce=([^;]+)/.exec(sends.header)?.[1]);
  });

  it('is told as one before a limit or a missing key is', async () => {
    const [phone, computer] = [await identity(), await identity()];
    const registers = await signed(phone, { type: 'push.register', token: deviceToken(), environment: 'production' });
    const { credential } = await (await post(registers)).json<{ credential: string }>();
    const sends = await signed(computer, { type: 'push.send', credential, ciphertext: CIPHERTEXT });
    await post(sends);
    for (let i = 0; i < 9; i++) await send(computer, credential);
    expect(answer(await send(computer, credential))).toBe('429 push-limit');
    expect(answer(await post(sends))).toBe('401 replayed');
    await withSettings({ APNS_KEY: '' }, async (bindings) => {
      expect([answer(await post(registers, { env: bindings })), answer(await post(sends, { env: bindings }))]).toEqual(['401 replayed', '401 replayed']);
    });
  });

  it('is looked at again by the desk, or one that was slow to get there would outlast its nonce', async () => {
    const [phone, computer] = [await identity(), await identity()];
    const credential = await credentialOf(phone);
    const old = { key: phone.key, ts: nowSeconds() - 61, nonce: freshNonce(), from: freshAddress() };
    expect(await pushDeskOf(env).register(old, deviceToken(), 'production')).toEqual({ refused: 'stale' });
    const hash = toBase64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(credential))));
    expect(await pushDeskOf(env).send({ ...old, key: computer.key }, hash)).toEqual({ refused: 'stale' });
  });
});

describe('the limits', () => {
  /** What so many asks one after another got, by answer. */
  async function tally(count: number, one: () => Promise<Response>): Promise<Record<string, number>> {
    const seen: Record<string, number> = {};
    for (let i = 0; i < count; i++) {
      const got = answer(await one());
      seen[got] = (seen[got] ?? 0) + 1;
    }
    return seen;
  }

  it('let a credential send 10 at once, then one a minute, through a sleep, and name the wait', async () => {
    const [phone, computer] = [await identity(), await identity()];
    const credential = await credentialOf(phone);
    expect(await tally(12, () => send(computer, credential))).toEqual({ 202: 10, '429 push-limit': 2 });
    pass(15_000);
    await evictDurableObject(pushDeskOf(env));
    const refused = await send(computer, credential);
    expect([answer(refused), wait(refused)]).toEqual(['429 push-limit', 45]);
    pass(45_000);
    expect(await tally(2, () => send(computer, credential))).toEqual({ 202: 1, '429 push-limit': 1 });
    // Another of the same phone's has its own.
    expect(answer(await send(computer, await credentialOf(phone)))).toBe('202');
  });

  it('let a credential send 200 in a day, and then name the wait until midnight UTC, or an hour', async () => {
    const [phone, computer] = [await identity(), await identity()];
    vi.setSystemTime(Math.ceil(Date.now() / DAY) * DAY);
    const credential = await credentialOf(phone);
    let sent = 0;
    for (; answer(await send(computer, credential)) === '202'; sent++) pass(MINUTE);
    expect(sent).toBe(200);
    expect(wait(await send(computer, credential))).toBe(3600);
    vi.setSystemTime(Math.ceil(Date.now() / DAY) * DAY - 90_500);
    expect(wait(await send(computer, credential))).toBe(91);
    pass(90_500);
    expect(answer(await send(computer, credential))).toBe('202');
  });

  it('let one address send 1,000 in a day, and others go on', async () => {
    const [phone, computer] = [await identity(), await identity()];
    const from = freshAddress();
    const credential = await credentialOf(phone);
    const meter = env.ADDRESS_METER.getByName(from);
    for (let i = 0; i < 999; i++) await meter.takePush('sends');
    expect(answer(await send(computer, credential, { from }))).toBe('202');
    await evictDurableObject(meter);
    const refused = await send(computer, credential, { from });
    expect([answer(refused), wait(refused)]).toEqual(['429 address-limit', 3600]);
    expect(answer(await send(computer, credential))).toBe('202');
    pass(DAY);
    expect(answer(await send(computer, credential, { from }))).toBe('202');
  });

  it('do not make a credential the property of a computer that was refused', async () => {
    const [phone, computer, other] = [await identity(), await identity(), await identity()];
    const from = freshAddress();
    const credential = await credentialOf(phone);
    for (let i = 0; i < 1000; i++) await env.ADDRESS_METER.getByName(from).takePush('sends');
    expect(answer(await send(other, credential, { from }))).toBe('429 address-limit');
    expect(answer(await send(computer, credential))).toBe('202');
  });

  it('let one address register 20 at once, then one a minute, and 100 in a day', async () => {
    const from = `2001:db8:9:1::1`;
    const other = `2001:db8:9:2::1`;
    let phones = 0;
    // A phone of its own each time, and an IPv6 site as one address.
    const one = async () => register(await identity(), undefined, { from: phones++ % 2 ? from : other });
    vi.setSystemTime(Math.ceil(Date.now() / DAY) * DAY);
    expect(await tally(22, one)).toEqual({ 200: 20, '429 address-limit': 2 });
    expect(wait(await one())).toBe(60);
    for (let i = 0; i < 80; i++) {
      pass(MINUTE);
      expect(answer(await one())).toBe('200');
    }
    pass(5 * MINUTE);
    const refused = await one();
    expect([answer(refused), wait(refused)]).toEqual(['429 address-limit', 3600]);
    expect(answer(await register(await identity()))).toBe('200');
  });

  it('let everyone send 5,000 and register 2,000 in a day, and take back what they like', async () => {
    const [phone, computer] = [await identity(), await identity()];
    const credential = await credentialOf(phone);
    const used = (sends: number, registrations: number) => runInDurableObject(pushDeskOf(env), (_desk: PushDesk, state) => {
      state.storage.kv.put('today', { day: Math.floor(Date.now() / DAY), sends, registrations });
    });
    await used(4999, 1999);
    expect([answer(await send(computer, credential)), answer(await register(phone))]).toEqual(['202', '200']);
    const refused = [await send(computer, credential), await register(phone)];
    expect(refused.map(answer)).toEqual(['429 day-full', '429 day-full']);
    expect(refused.map(wait)).toEqual([3600, 3600]);
    expect(answer(await unregister(phone, credential))).toBe('204');
    pass(DAY);
    expect(answer(await register(phone))).toBe('200');
  });

  it('let everyone send a twentieth of a larger day\'s requests, and register no more', async () => {
    const [phone, computer] = [await identity(), await identity()];
    const credential = await credentialOf(phone);
    const larger = (sends: number) => runInDurableObject(pushDeskOf(env), (desk: PushDesk, state) => {
      const held = desk as unknown as { env: Env };
      held.env = { ...held.env, RELAY_DAY_REQUESTS: '500000' };
      state.storage.kv.put('today', { day: Math.floor(Date.now() / DAY), sends, registrations: 2000 });
    });
    await larger(24_999);
    expect(answer(await send(computer, credential))).toBe('202');
    expect([answer(await send(computer, credential)), answer(await register(phone))]).toEqual(['429 day-full', '429 day-full']);
  });

  it('refuse a send that is refused anyway before its address pays for it', async () => {
    const [phone, computer, stranger] = [await identity(), await identity(), await identity()];
    const from = freshAddress();
    const credential = await credentialOf(phone);
    await tally(10, () => send(computer, credential));
    await tally(5, () => send(computer, credential, { from }));
    await tally(5, () => send(stranger, credential, { from }));
    await runInDurableObject(env.ADDRESS_METER.getByName(from), (_meter, state) => { expect(state.storage.kv.get('pushes')).toBeUndefined(); });
  });

  it('charge each of the three 60 frames of its address\'s day, and refuse all three once that is spent', async () => {
    const [phone, computer] = [await identity(), await identity()];
    const from = freshAddress();
    const meter = env.ADDRESS_METER.getByName(from);
    const credential = await credentialOf(phone);
    await meter.enter(999_820);
    expect((await Promise.all([register(phone, undefined, { from }), send(computer, credential, { from })])).map(answer)).toEqual(['200', '202']);
    expect(answer(await unregister(phone, credential, { from }))).toBe('204');
    for (const refused of [await register(phone, undefined, { from }), await send(computer, credential, { from }), await unregister(phone, credential, { from })]) {
      expect([answer(refused), wait(refused)]).toEqual(['429 day-limit', 3600]);
    }
  });

  it('refuse all three once the relay\'s own day is spent, so the website keeps its part', async () => {
    const [phone, computer] = [await identity(), await identity()];
    const credential = await credentialOf(phone);
    await env.ADDRESS_METER.getByName('everyone').spent('requests', 60_000);
    // What this isolate was told of the day is good for ten minutes.
    pass(11 * MINUTE);
    for (const refused of [await register(phone), await send(computer, credential), await unregister(phone, credential)]) expect(answer(refused)).toBe('429 day-full');
    expect(apple.asked).toEqual([]);
  });

  it('begin with the filter in front, which stops a flood before a signature is looked at', async () => {
    const no = { limit: () => Promise.resolve({ success: false }) } as unknown as RateLimit;
    const refused = await request({ method: 'POST', upgrade: false, path: '/v1/push/send', header: 'nonsense', env: { ADDRESS_LIMITER: no } });
    expect([answer(refused), wait(refused)]).toEqual(['429 address-limit', 60]);
  });
});

describe('the relay\'s Apple token', () => {
  const credentialAndComputer = async () => ({ computer: await identity(), credential: await credentialOf(await identity()) });

  it('is kept for 40 minutes, through a sleep, and then made anew', async () => {
    const { computer, credential } = await credentialAndComputer();
    const jwtAfter = async (ms: number) => {
      pass(ms);
      await evictDurableObject(pushDeskOf(env));
      expect(answer(await send(computer, credential))).toBe('202');
      return apple.last.jwt;
    };
    const first = await jwtAfter(0);
    expect(await jwtAfter(39 * MINUTE)).toBe(first);
    expect(await jwtAfter(MINUTE)).not.toBe(first);
  });

  it('is made anew when Apple says it is too old, but no sooner than twenty minutes after the last', async () => {
    const { computer, credential } = await credentialAndComputer();
    await send(computer, credential);
    const { jwt } = apple.last;
    const told = async () => {
      apple.says = { status: 403, reason: 'ExpiredProviderToken' };
      expect(answer(await send(computer, credential))).toBe('503 apple');
      apple.says = { status: 200 };
      expect(answer(await send(computer, credential))).toBe('202');
      return apple.last.jwt;
    };
    pass(19 * MINUTE);
    expect(await told()).toBe(jwt);
    pass(2 * MINUTE);
    expect(await told()).not.toBe(jwt);
  });

  it('is made once by two that need it at the same moment', async () => {
    const { computer, credential } = await credentialAndComputer();
    const hash = toBase64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(credential))));
    const signs = vi.spyOn(crypto.subtle, 'sign');
    const one = () => ({ key: computer.key, ts: nowSeconds(), nonce: freshNonce(), from: freshAddress() });
    await runInDurableObject(pushDeskOf(env), (desk: PushDesk) => Promise.all([desk.send(one(), hash), desk.send(one(), hash)]));
    expect(signs).toHaveBeenCalledTimes(1);
  });

  it('is not thrown away for what Apple says of the one before it', async () => {
    const { computer, credential } = await credentialAndComputer();
    await send(computer, credential);
    const { jwt } = apple.last;
    pass(21 * MINUTE);
    await pushDeskOf(env).expired('production', 'the one before');
    await send(computer, credential);
    expect(apple.last.jwt).toBe(jwt);
  });

  it.each([['another key', { APNS_KEY: env.APNS_SANDBOX_KEY, APNS_KEY_ID: 'NEWKEY0001' }], ['the id right that was wrong', { APNS_KEY_ID: 'NEWKEY0001' }]])('is made anew at once when the owner sets %s', async (_what, settings) => {
    const { computer, credential } = await credentialAndComputer();
    await send(computer, credential);
    await withSettings(settings, async (bindings) => {
      await send(computer, credential, { env: bindings });
      expect(JSON.parse(atob(apple.last.jwt.split('.')[0]))).toEqual({ alg: 'ES256', kid: 'NEWKEY0001' });
    });
  });

  it('is asked for before anything is counted: a key that is none costs nobody a notice, and shows nobody the key', async () => {
    const { computer, credential } = await credentialAndComputer();
    const before = await stored();
    await withSettings({ APNS_KEY: 'c2VjcmV0' }, async (bindings) => {
      const response = await send(computer, credential, { env: bindings });
      expect(answer(response)).toBe('503 unavailable');
      expect(await response.text()).not.toContain('c2VjcmV0');
    });
    expect(await stored()).toBe(before);
  });
});

describe('what the desk keeps', () => {
  it('is no credential, no address and no notice', async () => {
    const [phone, computer] = [await identity(), await identity()];
    const from = '10.77.66.55';
    const credential = await credentialOf(phone, undefined, { from });
    await send(computer, credential, { from });
    const kept = await stored();
    expect(kept).toContain(phone.key);
    for (const secret of [credential, credential.slice(4), from, CIPHERTEXT]) expect(kept).not.toContain(secret);
  });

  it('is at most 32 credentials of one phone: one more takes the place of the one unused the longest', async () => {
    const [phone, computer] = [await identity(), await identity()];
    const credentials: string[] = [];
    for (let i = 0; i < 32; i++) {
      credentials.push(await credentialOf(phone));
      pass(1000);
    }
    expect(answer(await send(computer, credentials[0]))).toBe('202');
    pass(1000);
    credentials.push(await credentialOf(phone));
    expect(await held()).toBe(32);
    expect(answer(await send(computer, credentials[1]))).toBe('410 no-credential');
    for (const one of [0, 2, 32]) expect(answer(await send(computer, credentials[one]))).toBe('202');
  });

  it('of a device goes when it comes back with another key, but not what it registered with the same, or for the other service', async () => {
    const [phone, again] = [await identity(), await identity()];
    const token = deviceToken();
    await credentialOf(phone, token);
    await credentialOf(phone, token);
    await credentialOf(phone, token, { environment: 'sandbox' });
    expect(await held()).toBe(3);
    await credentialOf(again, token);
    expect(await held()).toBe(2);
  });

  it('is forgotten after 90 days unused, and then nothing is left and nothing wakes it', async () => {
    const [phone, computer] = [await identity(), await identity()];
    const credential = await credentialOf(phone);
    pass(60 * DAY);
    expect(answer(await send(computer, credential))).toBe('202');
    pass(89 * DAY);
    await runDurableObjectAlarm(pushDeskOf(env));
    expect(await held()).toBe(1);
    pass(DAY);
    expect(answer(await send(computer, credential))).toBe('410 no-credential');
    await runDurableObjectAlarm(pushDeskOf(env));
    expect(await stored()).toBe('[[],[],[]]');
    await runInDurableObject(pushDeskOf(env), async (_desk: PushDesk, state) => { expect(await state.storage.getAlarm()).toBeNull(); });
  });

  it('holds no nonce of yesterday\'s once the day\'s alarm rang, one of just before midnight either', async () => {
    const [phone, computer] = [await identity(), await identity()];
    vi.setSystemTime(Math.ceil(Date.now() / DAY) * DAY - 1000);
    const credential = await credentialOf(phone);
    expect(answer(await send(computer, credential))).toBe('202');
    await runInDurableObject(pushDeskOf(env), async (_desk: PushDesk, state) => { vi.setSystemTime(await state.storage.getAlarm() as number); });
    // One that is still good must outlast the alarm.
    const now = await signed(computer, { type: 'push.send', credential: await credentialOf(phone), ciphertext: CIPHERTEXT });
    await post(now);
    await runDurableObjectAlarm(pushDeskOf(env));
    const [rows, registrations] = JSON.parse(await stored()) as [{ nonces: string }[], unknown[]];
    expect(rows.map(({ nonces }) => (JSON.parse(nonces) as unknown[]).length).sort()).toEqual([0, 1]);
    expect(registrations).toHaveLength(1);
    expect(answer(await post(now))).toBe('401 replayed');
  });

  it('of an address goes from its meter after midnight', async () => {
    const from = freshAddress();
    await credentialOf(await identity(), undefined, { from });
    const meter = env.ADDRESS_METER.getByName(from);
    pass(12 * HOUR + 1000);
    await runDurableObjectAlarm(meter);
    await runInDurableObject(meter, (_meter, state) => { expect([...state.storage.kv.list()]).toEqual([]); });
  });

  it('of an address stays through its alarm for as long as it limits anything', async () => {
    const meter = env.ADDRESS_METER.getByName(freshAddress());
    // Twenty registrations a minute before midnight are not whole again until twenty minutes later.
    vi.setSystemTime(Math.ceil(Date.now() / DAY) * DAY - MINUTE);
    for (let i = 0; i < 20; i++) await meter.takePush('registrations');
    pass(2 * MINUTE);
    await runDurableObjectAlarm(meter);
    await evictDurableObject(meter);
    expect([await meter.takePush('registrations'), await meter.takePush('registrations'), await meter.takePush('registrations')]).toEqual([0, 0, 60]);
    // One notice, and an alarm that rang for something else.
    const other = env.ADDRESS_METER.getByName(freshAddress());
    for (let i = 0; i < 1000; i++) await other.takePush('sends');
    await runDurableObjectAlarm(other);
    expect(await other.takePush('sends')).toBeGreaterThan(0);
  });

  it('is said to nobody: the counts hold what happened and Apple\'s reason, and no word is logged', async () => {
    const written: unknown[] = [];
    const COUNTS = { writeDataPoint: (point: unknown) => void written.push(point) } as unknown as AnalyticsEngineDataset;
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) => vi.spyOn(console, name));
    const [phone, computer] = [await identity(), await identity()];
    const credential = await credentialOf(phone, undefined, { env: { COUNTS } });
    await send(computer, credential, { env: { COUNTS } });
    apple.says = { status: 400, reason: `a word of its own about ${phone.key}` };
    await send(computer, credential, { env: { COUNTS } });
    apple.says = { status: 403, reason: 'BadEnvironmentKeyInToken' };
    await send(computer, credential, { env: { COUNTS } });
    apple.says = { status: 410, reason: 'Unregistered' };
    await send(computer, credential, { env: { COUNTS } });
    await unregister(phone, credential, { env: { COUNTS } });
    expect(written).toEqual([
      ['push', 'registered'], ['apple', 'Taken'], ['apple', 'Other'], ['refused', 'apple'], ['apple', 'BadEnvironmentKeyInToken'], ['refused', 'apple'], ['apple', 'Unregistered'], ['refused', 'no-credential'], ['push', 'unregistered'],
    ].map((blobs) => ({ indexes: [blobs[0]], blobs, doubles: [1] })));
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});
