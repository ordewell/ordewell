/**
 * ADR-0088's three uses of Noise, phone side and computer side: pairing
 * (`Noise_IKpsk1`, the QR secret as psk), connecting (`Noise_IK`) and push
 * (`Noise_K`, one way). The phone is the initiator of the first two; the
 * computer seals a push. The phone side is here for tests and vectors, and is
 * what the iOS app implements on CryptoKit.
 *
 * Each prologue is the label, the room key's 32 bytes, then the pairing id's
 * 16 bytes (pair) or the phone's relay key's 32 bytes (connect, push). The
 * first handshake message's payload is the phone's raw relay key; the second's
 * is empty.
 */
import { randomBytes } from 'node:crypto';
import { RELAY_LIMITS, isDisplayName, parseObject, toBase64url } from '../relay/codec';
import { NOISE_PROLOGUE_LABELS, NOISE_PROTOCOLS } from '../relay/noise';
import { PUSH_NOTICE_BUCKET } from '../relay/push';
import type { PairedPhone } from '../relay/records';
import { NoiseError, fromKey, sameBytes } from './crypto';
import { type SessionOptions, NoiseSession } from './session';
import { HandshakeState } from './state';
import type { E2eStore } from './store';

/** Noise K adds the ephemeral key and the tag to a push notice. */
const PUSH_OVERHEAD = 32 + 16;
const EMPTY = new Uint8Array(0);

export function noisePrologue(kind: keyof typeof NOISE_PROLOGUE_LABELS, room: Uint8Array, bound: Uint8Array): Buffer {
  checkLength(room, 32, 'the room key');
  checkLength(bound, kind === 'pair' ? 16 : 32, kind === 'pair' ? 'the pairing id' : 'the phone\'s relay key');
  return Buffer.concat([Buffer.from(NOISE_PROLOGUE_LABELS[kind], 'ascii'), room, bound]);
}

function checkLength(value: Uint8Array, length: number, what: string): void {
  if (value.length !== length) throw new NoiseError('bad-key', `${what} is ${value.length} bytes, not ${length}`);
}

/** What the phone knows of the computer and itself when it starts a handshake. */
interface PhoneSide extends SessionOptions {
  /** The phone's X25519 static private key. */
  phoneNoise: Uint8Array;
  /** The phone's Ed25519 relay public key. */
  phoneRelay: Uint8Array;
  /** The computer's relay public key, which names its room. */
  room: Uint8Array;
  /** The computer's X25519 static public key, from the QR code. */
  computerNoise: Uint8Array;
  /** A fixed ephemeral private key, for vectors only. */
  ephemeral?: Uint8Array;
}

export interface StartedHandshake {
  /** The first handshake message, one DATA frame's payload. */
  message: Buffer;
  /** Reads the computer's reply and returns the session. */
  finish(reply: Uint8Array): NoiseSession;
}

function startAsPhone(protocolName: string, prologue: Buffer, side: PhoneSide, psks: Uint8Array[]): StartedHandshake {
  checkLength(side.phoneRelay, 32, 'the phone\'s relay key');
  const handshake = new HandshakeState({
    protocolName, initiator: true, prologue, staticKey: side.phoneNoise, remoteStatic: side.computerNoise, psks, ephemeral: side.ephemeral,
  });
  const message = handshake.writeMessage(side.phoneRelay);
  return {
    message,
    finish(reply) {
      handshake.readMessage(reply);
      return new NoiseSession(handshake.finish(), side);
    },
  };
}

export function startConnect(side: PhoneSide): StartedHandshake {
  return startAsPhone(NOISE_PROTOCOLS.connect, noisePrologue('connect', side.room, side.phoneRelay), side, []);
}

export function startPairing(side: PhoneSide & { pairing: Uint8Array; secret: Uint8Array }): StartedHandshake {
  return startAsPhone(NOISE_PROTOCOLS.pair, noisePrologue('pair', side.room, side.pairing), side, [side.secret]);
}

/** What the computer is handed: its store, the first message and the phone's relay key as the relay named the sender. */
interface ComputerSide extends SessionOptions {
  store: E2eStore;
  peer: Uint8Array;
  message: Uint8Array;
  /** A fixed ephemeral private key, for vectors only. */
  ephemeral?: Uint8Array;
}

interface Responder {
  handshake: HandshakeState;
  remoteStatic: Buffer;
}

function respondAsComputer(side: ComputerSide, protocolName: string, prologue: Buffer, psks: Uint8Array[]): Responder {
  const identity = side.store.identity();
  const handshake = new HandshakeState({
    protocolName, initiator: false, prologue, staticKey: fromKey(identity.noise.private), psks, ephemeral: side.ephemeral,
  });
  const payload = handshake.readMessage(side.message);
  if (!sameBytes(payload, side.peer)) throw new NoiseError('wrong-peer', 'the first message names another relay key');
  const remoteStatic = handshake.peerStatic;
  if (!remoteStatic) throw new NoiseError('state', 'the first message carried no static key');
  return { handshake, remoteStatic };
}

export interface AcceptedConnection {
  /** The second handshake message, to send back. */
  reply: Buffer;
  session: NoiseSession;
  /** The paired phone this is, as devices.json listed it during the handshake. */
  phone: PairedPhone;
}

/**
 * Answers a phone's IK first message, if the phone is listed in devices.json
 * now, read from disk, with the relay key the relay named.
 */
export function acceptConnect(side: ComputerSide): AcceptedConnection {
  const room = fromKey(side.store.identity().relay.public);
  const { handshake, remoteStatic } = respondAsComputer(side, NOISE_PROTOCOLS.connect, noisePrologue('connect', room, side.peer), []);
  const phone = side.store.findPhone(remoteStatic);
  if (!phone || !sameBytes(fromKey(phone.relay), side.peer)) throw new NoiseError('unknown-device', 'the phone is not paired with this computer');
  const reply = handshake.writeMessage(EMPTY);
  return { reply, session: new NoiseSession(handshake.finish(), side), phone };
}

export interface AcceptedPairing {
  reply: Buffer;
  session: NoiseSession;
  /**
   * Reads the phone's first transport message, `{ "v": 1, "name": ... }` as
   * UTF-8 JSON, and only then lists the phone in devices.json. Refused, with
   * the session closed and nothing listed, for anything else.
   */
  confirm(frame: Uint8Array): PairedPhone;
}

/**
 * Answers a phone's IKpsk1 first message under the pending pairing. The
 * pairing is consumed once the message decrypts, so a wrong secret leaves it
 * for the right one, and of two daemons handed the same message only one
 * answers.
 */
export function acceptPairing(side: ComputerSide & { nowSeconds?: number }): AcceptedPairing {
  const pending = side.store.pendingPairing(side.nowSeconds ?? Math.floor(Date.now() / 1000));
  if (!pending) throw new NoiseError('no-pairing', 'no pairing is pending');
  const room = fromKey(side.store.identity().relay.public);
  const { handshake, remoteStatic } = respondAsComputer(
    side, NOISE_PROTOCOLS.pair, noisePrologue('pair', room, fromKey(pending.id, 16)), [fromKey(pending.secret)],
  );
  // Eight phones already: refused before the pairing is taken, so it is left for after a Remove.
  if (!side.store.hasRoomFor({ noise: toBase64url(remoteStatic), relay: toBase64url(side.peer) })) {
    throw new NoiseError('too-many-phones', `a computer pairs at most ${RELAY_LIMITS.maxPhones} phones`);
  }
  if (!side.store.consumePairing(pending.id)) throw new NoiseError('no-pairing', 'another daemon took the pairing');
  const reply = handshake.writeMessage(EMPTY);
  const session = new NoiseSession(handshake.finish(), side);
  let confirmed = false;
  return {
    reply,
    session,
    confirm(frame) {
      if (confirmed) throw new NoiseError('state', 'the pairing is already confirmed');
      const message = session.receive(frame);
      const name = message ? confirmationName(message) : undefined;
      if (name === undefined) {
        session.close();
        throw new NoiseError('bad-confirm', 'the first transport message is not a pairing confirmation');
      }
      const phone: PairedPhone = {
        id: toBase64url(randomBytes(16)),
        name,
        noise: toBase64url(remoteStatic),
        relay: toBase64url(side.peer),
        pairedAt: new Date().toISOString(),
      };
      try {
        side.store.addPhone(phone);
      } catch (err) {
        // Another daemon paired an eighth phone meanwhile, or devices.json is damaged.
        session.close();
        if (err instanceof NoiseError) throw err;
        throw new NoiseError('store', 'devices.json could not be updated');
      }
      confirmed = true;
      return phone;
    },
  };
}

function confirmationName(message: Buffer): string | undefined {
  const parsed = parseObject(message.toString('utf8'));
  if (!parsed.ok || parsed.value.v !== 1) return undefined;
  const name = parsed.value.name;
  return isDisplayName(name) ? name : undefined;
}

interface PushParties {
  room: Uint8Array;
  phoneRelay: Uint8Array;
}

/**
 * Seals a padded push notice for one phone: `e` and the ciphertext, which the
 * push endpoint carries as is. A notice over the 1792 bytes the phone reads is
 * refused, as is one not padded to {@link PUSH_NOTICE_BUCKET}, whose length
 * would show to Apple and the endpoint (ADR-0088).
 */
export function sealPush(push: PushParties & { computerNoise: Uint8Array; phoneNoise: Uint8Array; notice: Uint8Array; ephemeral?: Uint8Array }): Buffer {
  const length = push.notice.length;
  if (length > RELAY_LIMITS.maxPushNoticeBytes || length + PUSH_OVERHEAD > RELAY_LIMITS.maxPushCiphertextBytes) {
    throw new NoiseError('too-large', `a notice of ${length} bytes`);
  }
  if (length === 0 || length % PUSH_NOTICE_BUCKET !== 0) {
    throw new NoiseError('unpadded', `a notice of ${length} bytes, not a multiple of ${PUSH_NOTICE_BUCKET}`);
  }
  const handshake = new HandshakeState({
    protocolName: NOISE_PROTOCOLS.push, initiator: true, prologue: noisePrologue('push', push.room, push.phoneRelay),
    staticKey: push.computerNoise, remoteStatic: push.phoneNoise, ephemeral: push.ephemeral,
  });
  return handshake.writeMessage(push.notice);
}

/** The phone's side of {@link sealPush}: the notice, if it was sealed for this phone by this computer. */
export function openPush(push: PushParties & { phoneNoise: Uint8Array; computerNoise: Uint8Array; message: Uint8Array }): Buffer {
  const handshake = new HandshakeState({
    protocolName: NOISE_PROTOCOLS.push, initiator: false, prologue: noisePrologue('push', push.room, push.phoneRelay),
    staticKey: push.phoneNoise, remoteStatic: push.computerNoise,
  });
  return handshake.readMessage(push.message);
}
