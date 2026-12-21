import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { homeEnv, removeDir, setEnv } from '../../../testEnv';
import { PUSH_NOTICE_BUCKET, RELAY_LIMITS, encodePushNotice, fromBase64url, toBase64url } from '../../relay';
import { NoiseError, generateX25519 } from '../crypto';
import { acceptConnect, acceptPairing, openPush, sealPush, startConnect, startPairing } from '../handshakes';
import { E2eStore } from '../store';

let home: string;
let restore: () => void;
const NOW = 1_797_500_000;
const bytes = (text: string) => fromBase64url(text) as Uint8Array;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ordewell-noise-'));
  restore = setEnv(homeEnv(home));
});
afterEach(async () => {
  restore();
  await removeDir(home);
});

function refusal(run: () => unknown): string {
  try {
    run();
  } catch (err) {
    if (err instanceof NoiseError) return err.code;
    throw err;
  }
  throw new Error('not refused');
}

/** A phone: its Noise key pair and its relay key. */
function makePhone() {
  return { noise: generateX25519(), relay: randomBytes(32) };
}

/** Pairs `phone` with the computer in `store`, as the whole flow does, and returns both sessions. */
function pair(store: E2eStore, phone = makePhone(), name = 'Alex’s iPhone') {
  const identity = store.identity();
  const pending = store.openPairing(NOW);
  const started = startPairing({
    phoneNoise: phone.noise.privateKey, phoneRelay: phone.relay, room: bytes(identity.relay.public), computerNoise: bytes(identity.noise.public),
    pairing: bytes(pending.id), secret: bytes(pending.secret),
  });
  const accepted = acceptPairing({ store, peer: phone.relay, message: started.message, nowSeconds: NOW });
  const phoneSession = started.finish(accepted.reply);
  const [confirm] = phoneSession.send(Buffer.from(JSON.stringify({ v: 1, name })));
  const paired = accepted.confirm(confirm);
  return { phone, paired, phoneSession, computerSession: accepted.session };
}

function connect(store: E2eStore, phone: ReturnType<typeof makePhone>, options: { peer?: Uint8Array; computerNoise?: Uint8Array } = {}) {
  const identity = store.identity();
  const started = startConnect({
    phoneNoise: phone.noise.privateKey, phoneRelay: phone.relay, room: bytes(identity.relay.public),
    computerNoise: options.computerNoise ?? bytes(identity.noise.public),
  });
  const accepted = acceptConnect({ store, peer: options.peer ?? phone.relay, message: started.message });
  return { accepted, phoneSession: started.finish(accepted.reply) };
}

describe('pairing (Noise_IKpsk1)', () => {
  it('lists the phone only once its first transport message, the confirmation, arrives', () => {
    const store = new E2eStore();
    const phone = makePhone();
    const identity = store.identity();
    const pending = store.openPairing(NOW);
    const started = startPairing({
      phoneNoise: phone.noise.privateKey, phoneRelay: phone.relay, room: bytes(identity.relay.public), computerNoise: bytes(identity.noise.public),
      pairing: bytes(pending.id), secret: bytes(pending.secret),
    });
    const accepted = acceptPairing({ store, peer: phone.relay, message: started.message, nowSeconds: NOW });
    expect(store.phones()).toEqual([]);
    const phoneSession = started.finish(accepted.reply);
    expect(store.phones()).toEqual([]);
    const paired = accepted.confirm(phoneSession.send(Buffer.from(JSON.stringify({ v: 1, name: 'Alex’s iPhone' })))[0]);
    expect(store.phones()).toEqual([paired]);
    expect(paired).toMatchObject({ name: 'Alex’s iPhone', noise: toBase64url(phone.noise.publicKey), relay: toBase64url(phone.relay) });
    expect(bytes(paired.id)).toHaveLength(16);
  });

  it('leaves a session both sides use, in both directions', () => {
    const { phoneSession, computerSession } = pair(new E2eStore());
    expect(computerSession.receive(phoneSession.send(Buffer.from('hello computer'))[0])?.toString()).toBe('hello computer');
    expect(phoneSession.receive(computerSession.send(Buffer.from('hello phone'))[0])?.toString()).toBe('hello phone');
    expect(phoneSession.handshakeHash.equals(computerSession.handshakeHash)).toBe(true);
  });

  it('refuses a wrong secret, and the pairing stays pending for the right one', () => {
    const store = new E2eStore();
    const phone = makePhone();
    const identity = store.identity();
    const pending = store.openPairing(NOW);
    const started = startPairing({
      phoneNoise: phone.noise.privateKey, phoneRelay: phone.relay, room: bytes(identity.relay.public), computerNoise: bytes(identity.noise.public),
      pairing: bytes(pending.id), secret: randomBytes(32),
    });
    expect(refusal(() => acceptPairing({ store, peer: phone.relay, message: started.message, nowSeconds: NOW }))).toBe('decrypt');
    expect(store.pendingPairing(NOW)).toEqual(pending);
  });

  it('refuses a pairing that expired', () => {
    const store = new E2eStore();
    const phone = makePhone();
    const identity = store.identity();
    const pending = store.openPairing(NOW);
    const started = startPairing({
      phoneNoise: phone.noise.privateKey, phoneRelay: phone.relay, room: bytes(identity.relay.public), computerNoise: bytes(identity.noise.public),
      pairing: bytes(pending.id), secret: bytes(pending.secret),
    });
    expect(refusal(() => acceptPairing({ store, peer: phone.relay, message: started.message, nowSeconds: NOW + 300 }))).toBe('no-pairing');
  });

  it('pairs once: a second daemon handed the same first message is refused', () => {
    const store = new E2eStore();
    const phone = makePhone();
    const identity = store.identity();
    const pending = store.openPairing(NOW);
    const started = startPairing({
      phoneNoise: phone.noise.privateKey, phoneRelay: phone.relay, room: bytes(identity.relay.public), computerNoise: bytes(identity.noise.public),
      pairing: bytes(pending.id), secret: bytes(pending.secret),
    });
    acceptPairing({ store, peer: phone.relay, message: started.message, nowSeconds: NOW });
    expect(refusal(() => acceptPairing({ store: new E2eStore(), peer: phone.relay, message: started.message, nowSeconds: NOW }))).toBe('no-pairing');
    expect(readdirSync(join(home, '.ordewell', 'e2e', 'pairing'))).toEqual([]);
  });

  it('refuses a first message whose relay key is not the peer the relay named', () => {
    const store = new E2eStore();
    const phone = makePhone();
    const identity = store.identity();
    const pending = store.openPairing(NOW);
    const started = startPairing({
      phoneNoise: phone.noise.privateKey, phoneRelay: phone.relay, room: bytes(identity.relay.public), computerNoise: bytes(identity.noise.public),
      pairing: bytes(pending.id), secret: bytes(pending.secret),
    });
    expect(refusal(() => acceptPairing({ store, peer: randomBytes(32), message: started.message, nowSeconds: NOW }))).toBe('wrong-peer');
  });

  it('refuses a confirmation that is not one, and lists nothing', () => {
    const store = new E2eStore();
    const phone = makePhone();
    const identity = store.identity();
    const pending = store.openPairing(NOW);
    const started = startPairing({
      phoneNoise: phone.noise.privateKey, phoneRelay: phone.relay, room: bytes(identity.relay.public), computerNoise: bytes(identity.noise.public),
      pairing: bytes(pending.id), secret: bytes(pending.secret),
    });
    const accepted = acceptPairing({ store, peer: phone.relay, message: started.message, nowSeconds: NOW });
    const phoneSession = started.finish(accepted.reply);
    expect(refusal(() => accepted.confirm(phoneSession.send(Buffer.from(JSON.stringify({ v: 1, name: 'a\nb' })))[0]))).toBe('bad-confirm');
    expect(store.phones()).toEqual([]);
  });

  /** Starts a pairing for `phone` and answers it, stopping before the confirmation. */
  function acceptOnly(store: E2eStore, phone = makePhone()) {
    const identity = store.identity();
    const pending = store.openPairing(NOW);
    const started = startPairing({
      phoneNoise: phone.noise.privateKey, phoneRelay: phone.relay, room: bytes(identity.relay.public), computerNoise: bytes(identity.noise.public),
      pairing: bytes(pending.id), secret: bytes(pending.secret),
    });
    return { pending, started, accept: () => acceptPairing({ store, peer: phone.relay, message: started.message, nowSeconds: NOW }) };
  }
  const confirmation = Buffer.from(JSON.stringify({ v: 1, name: 'Ninth' }));

  it('refuses a ninth phone before taking the pairing, which stays for after a Remove', () => {
    const store = new E2eStore();
    for (let n = 0; n < 8; n++) pair(store);
    const { pending, accept } = acceptOnly(store);
    expect(refusal(accept)).toBe('too-many-phones');
    expect(store.pendingPairing(NOW)).toEqual(pending);
    expect(store.phones()).toHaveLength(8);
  });

  it('refuses a confirmation the phone list has no room for any more, closing the session', () => {
    const store = new E2eStore();
    for (let n = 0; n < 7; n++) pair(store);
    const { started, accept } = acceptOnly(store);
    const accepted = accept();
    const phoneSession = started.finish(accepted.reply);
    pair(store); // another daemon pairs the eighth meanwhile
    expect(refusal(() => accepted.confirm(phoneSession.send(confirmation)[0]))).toBe('too-many-phones');
    expect(refusal(() => accepted.session.send(Buffer.from('late')))).toBe('state');
    expect(refusal(() => accepted.confirm(phoneSession.send(confirmation)[0]))).toBe('state');
    expect(store.phones()).toHaveLength(8);
  });

  it('refuses a confirmation when devices.json cannot be updated, closing the session', () => {
    const store = new E2eStore();
    const { started, accept } = acceptOnly(store);
    const accepted = accept();
    const phoneSession = started.finish(accepted.reply);
    writeFileSync(join(home, '.ordewell', 'e2e', 'devices.json'), '{"v":1,"phones":[{"id":"x"}]}');
    expect(refusal(() => accepted.confirm(phoneSession.send(confirmation)[0]))).toBe('store');
    expect(refusal(() => accepted.session.send(Buffer.from('late')))).toBe('state');
  });
});

describe('connecting (Noise_IK)', () => {
  it('connects a paired phone, and the computer learns which', () => {
    const store = new E2eStore();
    const { phone, paired } = pair(store);
    const { accepted, phoneSession } = connect(store, phone);
    expect(accepted.phone).toEqual(paired);
    expect(accepted.session.receive(phoneSession.send(Buffer.from('ping'))[0])?.toString()).toBe('ping');
    expect(phoneSession.receive(accepted.session.send(Buffer.from('pong'))[0])?.toString()).toBe('pong');
  });

  it('refuses a phone that never paired', () => {
    const store = new E2eStore();
    pair(store);
    expect(refusal(() => connect(store, makePhone()))).toBe('unknown-device');
  });

  it('refuses a phone once it is removed, read from devices.json on the next handshake', () => {
    const store = new E2eStore();
    const { phone, paired } = pair(store);
    connect(store, phone);
    expect(new E2eStore().removePhone(paired.id)).toBe(true);
    expect(refusal(() => connect(store, phone))).toBe('unknown-device');
  });

  it('refuses a phone that sends under another phone\'s relay key, which the prologue binds', () => {
    const store = new E2eStore();
    const { phone } = pair(store);
    const other = pair(store, makePhone(), 'Other');
    expect(refusal(() => connect(store, phone, { peer: bytes(other.paired.relay) }))).toBe('decrypt');
  });

  it('refuses a handshake made for another computer\'s static key', () => {
    const store = new E2eStore();
    const { phone } = pair(store);
    expect(refusal(() => connect(store, phone, { computerNoise: generateX25519().publicKey }))).toBe('decrypt');
  });

  it('refuses a first message whose ephemeral key is a low-order point', () => {
    const store = new E2eStore();
    const { phone } = pair(store);
    const identity = store.identity();
    const started = startConnect({ phoneNoise: phone.noise.privateKey, phoneRelay: phone.relay, room: bytes(identity.relay.public), computerNoise: bytes(identity.noise.public) });
    for (const point of ['00'.repeat(32), `01${'00'.repeat(31)}`, 'e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800']) {
      const message = Buffer.from(started.message);
      Buffer.from(point, 'hex').copy(message, 0);
      expect(refusal(() => acceptConnect({ store, peer: phone.relay, message }))).toBe('low-order');
    }
  });

  it('refuses a truncated first message', () => {
    const store = new E2eStore();
    const { phone } = pair(store);
    const identity = store.identity();
    const started = startConnect({ phoneNoise: phone.noise.privateKey, phoneRelay: phone.relay, room: bytes(identity.relay.public), computerNoise: bytes(identity.noise.public) });
    expect(refusal(() => acceptConnect({ store, peer: phone.relay, message: started.message.subarray(0, 60) }))).toBe('short');
    expect(refusal(() => acceptConnect({ store, peer: phone.relay, message: started.message.subarray(0, started.message.length - 1) }))).toBe('decrypt');
  });
});

describe('a session', () => {
  function session() {
    const store = new E2eStore();
    const { phone } = pair(store);
    const { accepted, phoneSession } = connect(store, phone);
    return { phone: phoneSession, computer: accepted.session };
  }

  it('refuses a replayed frame, and is closed after', () => {
    const { phone, computer } = session();
    const frame = phone.send(Buffer.from('once'))[0];
    computer.receive(frame);
    expect(refusal(() => computer.receive(frame))).toBe('decrypt');
    expect(refusal(() => computer.receive(phone.send(Buffer.from('next'))[0]))).toBe('state');
  });

  it('refuses frames out of order', () => {
    const { phone, computer } = session();
    const first = phone.send(Buffer.from('first'))[0];
    const second = phone.send(Buffer.from('second'))[0];
    expect(refusal(() => computer.receive(second))).toBe('decrypt');
    expect(first).toBeDefined();
  });

  it('refuses a truncated or changed frame', () => {
    const { phone, computer } = session();
    const frame = phone.send(Buffer.from('whole'))[0];
    expect(refusal(() => computer.receive(frame.subarray(0, frame.length - 1)))).toBe('decrypt');
    const fresh = session();
    expect(refusal(() => fresh.computer.receive(Buffer.alloc(15)))).toBe('short');
  });

  it('carries a message longer than one Noise message in several frames', () => {
    const { phone, computer } = session();
    const big = randomBytes(200_000);
    const frames = phone.send(big);
    expect(frames.length).toBe(4);
    for (const frame of frames) expect(frame.length).toBeLessThanOrEqual(65535);
    const received = frames.map((frame) => computer.receive(frame));
    expect(received.slice(0, -1)).toEqual([undefined, undefined, undefined]);
    expect(received.at(-1)?.equals(big)).toBe(true);
  });

  it('rekeys a direction on a REKEY frame, after which the old key no longer opens frames', () => {
    const { phone, computer } = session();
    const rekey = phone.rekey();
    const before = phone.send(Buffer.from('new key'))[0];
    expect(computer.receive(rekey)).toBeUndefined();
    expect(computer.receive(before)?.toString()).toBe('new key');
    // The other direction keeps its key.
    expect(phone.receive(computer.send(Buffer.from('same key'))[0])?.toString()).toBe('same key');
  });

  it('refuses the frames after a REKEY frame that was dropped', () => {
    const { phone, computer } = session();
    phone.rekey();
    expect(refusal(() => computer.receive(phone.send(Buffer.from('under the new key'))[0]))).toBe('decrypt');
  });

  it('rekeys by itself every so many frames', () => {
    const store = new E2eStore();
    const { phone: phoneKeys } = pair(store);
    const identity = store.identity();
    const started = startConnect({
      phoneNoise: phoneKeys.noise.privateKey, phoneRelay: phoneKeys.relay, room: bytes(identity.relay.public), computerNoise: bytes(identity.noise.public),
      rekeyEvery: 2,
    });
    const accepted = acceptConnect({ store, peer: phoneKeys.relay, message: started.message });
    const phone = started.finish(accepted.reply);
    const frames = [1, 2, 3].flatMap((n) => phone.send(Buffer.from(`m${n}`)));
    expect(frames).toHaveLength(4);
    expect(frames.map((frame) => accepted.session.receive(frame)?.toString())).toEqual(['m1', 'm2', undefined, 'm3']);
  });

  it('counts the peer as confirmed only once a frame from it decrypts', () => {
    const { phone, computer } = session();
    expect(computer.peerConfirmed).toBe(false);
    computer.receive(phone.send(Buffer.from('hello'))[0]);
    expect(computer.peerConfirmed).toBe(true);
  });

  it('refuses everything once closed', () => {
    const { phone, computer } = session();
    computer.close();
    expect(refusal(() => computer.receive(phone.send(Buffer.from('late'))[0]))).toBe('state');
    expect(refusal(() => computer.send(Buffer.from('late')))).toBe('state');
  });
});

describe('push (Noise_K)', () => {
  const room = randomBytes(32);

  it('opens on the phone it was sealed for, from the computer it names', () => {
    const computer = generateX25519();
    const phone = { noise: generateX25519(), relay: randomBytes(32) };
    const notice = Buffer.from(`${JSON.stringify({ v: 1, id: 'x' })}`.padEnd(256, ' '));
    const sealed = sealPush({ computerNoise: computer.privateKey, phoneNoise: phone.noise.publicKey, room, phoneRelay: phone.relay, notice });
    expect(sealed).toHaveLength(256 + 48);
    expect(openPush({ phoneNoise: phone.noise.privateKey, computerNoise: computer.publicKey, room, phoneRelay: phone.relay, message: sealed }).equals(notice)).toBe(true);
  });

  it('refuses a push from another computer, or for another phone or room', () => {
    const computer = generateX25519();
    const phone = { noise: generateX25519(), relay: randomBytes(32) };
    const sealed = sealPush({ computerNoise: computer.privateKey, phoneNoise: phone.noise.publicKey, room, phoneRelay: phone.relay, notice: Buffer.alloc(PUSH_NOTICE_BUCKET, 0x20) });
    const open = (overrides: Partial<Parameters<typeof openPush>[0]>) => refusal(() => openPush({
      phoneNoise: phone.noise.privateKey, computerNoise: computer.publicKey, room, phoneRelay: phone.relay, message: sealed, ...overrides,
    }));
    expect(open({ computerNoise: generateX25519().publicKey })).toBe('decrypt');
    expect(open({ phoneNoise: generateX25519().privateKey })).toBe('decrypt');
    expect(open({ room: randomBytes(32) })).toBe('decrypt');
    expect(open({ phoneRelay: randomBytes(32) })).toBe('decrypt');
  });

  it('refuses a notice over the 1792 bytes the phone reads, and seals one of exactly that', () => {
    const computer = generateX25519();
    const phone = generateX25519();
    const seal = (notice: Buffer) => sealPush({ computerNoise: computer.privateKey, phoneNoise: phone.publicKey, room, phoneRelay: room, notice });
    expect(seal(Buffer.alloc(RELAY_LIMITS.maxPushNoticeBytes, 0x20))).toHaveLength(RELAY_LIMITS.maxPushNoticeBytes + 48);
    expect(refusal(() => seal(Buffer.alloc(RELAY_LIMITS.maxPushNoticeBytes + PUSH_NOTICE_BUCKET, 0x20)))).toBe('too-large');
    expect(refusal(() => seal(Buffer.alloc(RELAY_LIMITS.maxPushNoticeBytes + 8, 0x20)))).toBe('too-large');
    expect(refusal(() => seal(Buffer.alloc(2001)))).toBe('too-large');
  });

  it('refuses a notice not padded to the bucket, whose length would show', () => {
    const computer = generateX25519();
    const phone = generateX25519();
    const seal = (notice: Buffer) => sealPush({ computerNoise: computer.privateKey, phoneNoise: phone.publicKey, room, phoneRelay: room, notice });
    expect(refusal(() => seal(Buffer.alloc(5)))).toBe('unpadded');
    expect(refusal(() => seal(Buffer.alloc(0)))).toBe('unpadded');
    expect(refusal(() => seal(Buffer.alloc(PUSH_NOTICE_BUCKET + 1)))).toBe('unpadded');
  });

  it('seals what encodePushNotice makes', () => {
    const computer = generateX25519();
    const phone = generateX25519();
    const notice = Buffer.from(encodePushNotice({ v: 1, id: toBase64url(randomBytes(16)), ts: NOW, kind: 'needs-you', title: 'Ordewell', body: 'A question' }));
    expect(sealPush({ computerNoise: computer.privateKey, phoneNoise: phone.publicKey, room, phoneRelay: room, notice })).toHaveLength(notice.length + 48);
  });
});
