import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  OFFICIAL_PUSH_URL, RELAY_LIMITS, RELAY_PATHS, checkRelayAuthTime, decodePushMessage, decodePushNotice, decodeRelayAuth, encodePushMessage,
  encodePushNotice, fromBase64url, openPush, pushCollapse, relayAuthSigningString, type PushNotice, type WireResult,
} from '../../..';

/*
 * Push as the phone, the computer and the relay all read it (ADR-0088,
 * "Push"; protocol/README.md). The endpoint is the relay's, which cannot import
 * core, and the phone's half is Swift: what is checked here is that core's codec
 * and sealing agree with the file both are held to, and that the file agrees
 * with itself.
 */

interface Request { name: string; method: string; path: string; host: string; now: number; header: string; body: string }
interface Vectors {
  version: number;
  keys: Record<'otherComputerRelay' | 'otherComputerNoise', { public: string; private: string }>;
  requests: (Request & { signingString: string; answer: { status: number; body?: string } })[];
  refused: (Request & { status: number; reason: string })[];
  story: { name: string; by: string; action: string; credential?: string; gets?: string; again?: true; apple?: number; device?: string; status: number; reason?: string }[];
  off: { name: string; keys: string[]; action: string; environment?: string; status: number; reason?: string }[];
  apple: {
    requests: { name: string; now: number; registered: { token: string; environment: string }; send: { ciphertext: string; collapse?: string }; url: string; headers: Record<string, string>; body: string }[];
    answers: { apple: { status: number; reason?: string }; status: number; reason?: string; forgets: boolean }[];
  };
  notices: { seen: string[]; now: number; shown: { name: string; ciphertext: string; notice: PushNotice }[]; fixed: { name: string; ciphertext: string; why: string }[] };
  collapse: { name: string; phone: string; session: string; wait: string; collapse: string }[];
}

const read = <T>(file: string): T => JSON.parse(readFileSync(join(__dirname, '../../../../../../protocol/vectors', file), 'utf8')) as T;
const vectors = read<Vectors>('push.json');
const { keys } = read<{ keys: Record<'computerRelay' | 'computerNoise' | 'phoneRelay' | 'phoneNoise', { public: string; private: string }> }>('wire.json');
const raw = (text: string): Uint8Array => fromBase64url(text) as Uint8Array;
const named = <T extends { name: string }>(list: T[]) => list.map((entry) => [entry.name, entry] as const);

function ok<T>(result: WireResult<T>): T {
  if (!result.ok) throw new Error(`refused: ${result.error} (${result.detail})`);
  return result.value;
}

const ROUTES: Record<string, string> = {
  [RELAY_PATHS.pushRegister]: 'push.register', [RELAY_PATHS.pushSend]: 'push.send', [RELAY_PATHS.pushUnregister]: 'push.unregister',
};

/** What the endpoint says before it looks at what it holds, in the ADR's order. */
function judged({ path, host, now, header, body }: Request): string {
  const auth = decodeRelayAuth(header);
  if (!auth.ok || auth.value.action !== ROUTES[path]) return 'bad-header';
  if (!checkRelayAuthTime(auth.value, now).ok) return 'stale';
  if (Buffer.byteLength(body) > RELAY_LIMITS.maxPushBodyBytes) return 'too-large';
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw(auth.value.key)]);
  const signed = verify(null, Buffer.from(relayAuthSigningString(auth.value, host)), createPublicKey({ key: spki, format: 'der', type: 'spki' }), raw(auth.value.sig));
  if (!signed || createHash('sha256').update(body).digest('base64url') !== auth.value.body) return 'bad-signature';
  const message = decodePushMessage(body);
  if (!message.ok || message.value.type !== auth.value.action) return 'bad-body';
  return 'let by';
}

describe('a request to the push endpoint', () => {
  it.each(named(vectors.requests))('%s: signed as the ADR says, for the official relay', (_name, request) => {
    expect(judged(request)).toBe('let by');
    expect(relayAuthSigningString(ok(decodeRelayAuth(request.header)), request.host)).toBe(request.signingString);
    expect(`https://${request.host}`).toBe(OFFICIAL_PUSH_URL);
    expect(JSON.parse(encodePushMessage(ok(decodePushMessage(request.body))))).toEqual(JSON.parse(request.body));
    if (request.answer.body !== undefined) expect(ok(decodePushMessage(request.answer.body)).type).toBe('push.credential');
  });

  it.each(named(vectors.refused))('is refused: %s', (_name, request) => {
    expect(judged(request)).toBe(request.reason);
  });

  // The app takes a 403 from the relay for its removal by a computer, so nothing here may be one.
  it('is never answered with a 403', () => {
    const statuses = [...vectors.refused, ...vectors.off, ...vectors.story, ...vectors.apple.answers].map(({ status }) => status);
    expect(statuses).not.toContain(403);
  });
});

describe('what a credential is good for', () => {
  // As little of an endpoint as the ADR's rules take, to hold the story to them.
  it('is as the story tells it', () => {
    const rows = new Map<string, { phone: string; device: string; computer?: string }>();
    const given = new Map<string, string>();
    let last: string | undefined;
    for (const { name, by, action, credential = '', gets, again, apple, device = by, status, reason } of vectors.story) {
      const known = given.get(credential) ?? credential;
      const row = rows.get(known);
      let answer: [number, string?];
      if (action === 'push.register') {
        given.set(gets as string, `credential ${rows.size + given.size}`);
        for (const [held, other] of rows) if (other.device === device && other.phone !== by) rows.delete(held);
        rows.set(given.get(gets as string) as string, { phone: by, device });
        answer = [200];
      } else if (action === 'push.unregister') {
        if (row?.phone === by) rows.delete(known);
        answer = [204];
      } else if (!row || (row.computer ?? by) !== by) answer = [410, 'no-credential'];
      else if (again && last === known) answer = [401, 'replayed'];
      else {
        // Before Apple is asked, and kept whatever it says.
        row.computer = by;
        last = known;
        answer = apple === undefined ? [202] : [503, 'apple'];
      }
      expect(answer, name).toEqual(reason === undefined ? [status] : [status, reason]);
    }
  });
});

describe('what Apple is told', () => {
  it.each(named(vectors.apple.requests))('%s: a fixed text and what only the phone can read', (_name, { registered, send, url, headers, body, now }) => {
    expect(JSON.parse(body)).toEqual({
      aps: { alert: { title: 'Ordewell', body: 'News from one of your computers.' }, sound: 'default', 'mutable-content': 1 },
      ordewell: { v: 1, ciphertext: send.ciphertext },
    });
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(4096);
    expect(url).toBe(`https://api.${registered.environment === 'sandbox' ? 'sandbox.' : ''}push.apple.com/3/device/${registered.token}`);
    expect(headers['apns-collapse-id']).toBe(send.collapse);
    expect(Number(headers['apns-expiration'])).toBe(now + 86_400);
  });

  it('forgets a credential for exactly the answers that say its token is dead', () => {
    for (const { apple, status, reason, forgets } of vectors.apple.answers) expect(forgets, JSON.stringify(apple)).toBe(status === 410 && reason === 'no-credential');
  });
});

describe('a notice', () => {
  const open = (ciphertext: string) => openPush({
    room: raw(keys.computerRelay.public), phoneRelay: raw(keys.phoneRelay.public), phoneNoise: raw(keys.phoneNoise.private), computerNoise: raw(keys.computerNoise.public),
    message: raw(ciphertext),
  });

  /** What the phone does with one, in the ADR's words. */
  const shown = (ciphertext: string): PushNotice | string => {
    let text: string;
    try {
      text = open(ciphertext).toString();
    } catch {
      return 'sealed';
    }
    const notice = decodePushNotice(text);
    if (!notice.ok) return 'notice';
    if (vectors.notices.seen.includes(notice.value.id)) return 'seen';
    const age = vectors.notices.now - notice.value.ts;
    if (age < -3600) return 'early';
    return age >= 172_800 ? 'old' : notice.value;
  };

  it.each(named(vectors.notices.shown))('is shown: %s', (_name, { ciphertext, notice }) => {
    expect(shown(ciphertext)).toEqual(notice);
    expect(open(ciphertext).toString()).toBe(encodePushNotice(notice));
  });

  it('is as long as any other, whatever it says', () => {
    expect(new Set([...vectors.notices.shown.map(({ ciphertext }) => ciphertext.length)])).toEqual(new Set([Math.ceil((1792 + 48) * 4 / 3)]));
  });

  it.each(named(vectors.notices.fixed))('leaves the fixed text: %s', (_name, { ciphertext, why }) => {
    expect(shown(ciphertext)).toBe(why);
  });

  it('names a folder in one line that fits, or not at all', () => {
    const { notice } = vectors.notices.shown[0];
    for (const workspace of ['', 'w'.repeat(513), 'é'.repeat(257), '/a\nb', '/a\u0000b']) {
      expect(decodePushNotice(JSON.stringify({ ...notice, workspace })), workspace).toMatchObject({ ok: false, error: 'bad-field' });
    }
  });
});

describe('the id a repeated notice replaces the last by', () => {
  const computer = { noise: keys.computerNoise.private };

  it.each(named(vectors.collapse))('%s', (_name, { phone, session, wait, collapse }) => {
    expect(pushCollapse(raw(computer.noise), { phone, session, wait })).toBe(collapse);
  });

  it('tells nobody without the computer\'s key which wait it is, nor that two phones were told of one', () => {
    const ids = vectors.collapse.map(({ collapse }) => collapse);
    expect(new Set(ids).size).toBe(ids.length);
    const [{ phone, session, wait, collapse }] = vectors.collapse;
    expect(pushCollapse(raw(vectors.keys.otherComputerNoise.private), { phone, session, wait })).not.toBe(collapse);
  });
});
