/**
 * Makes protocol/vectors/noise/ordewell.json from the test keys in wire.json
 * and fixed ephemerals. Run by ordewellVectors.test.ts with
 * ORDEWELL_WRITE_NOISE_VECTORS=1; every other run checks the file instead.
 * These are transcripts of this implementation: the published vectors are
 * what hold the primitives and patterns to other implementations.
 */
import { encodePushNotice, fromBase64url, type PushNotice } from '../../relay';
import { NOISE_PROTOCOLS } from '../../relay/noise';
import { x25519PublicKey } from '../crypto';
import { noisePrologue } from '../handshakes';
import { FRAME_KIND } from '../session';
import { type HandshakeResult, HandshakeState } from '../state';
import type { OrdewellNoiseRefusal, OrdewellNoiseTranscript } from '../vectors';

interface WireKeys { private: string; public: string }
export interface WireVectors {
  keys: Record<'computerRelay' | 'phoneRelay' | 'computerNoise' | 'phoneNoise', WireKeys>;
  pendingPairing: { valid: { decoded: { id: string; secret: string } }[] };
  pushNotice: { valid: { decoded: PushNotice }[] };
}

const raw = (text: string) => Buffer.from(fromBase64url(text) as Uint8Array);
const hexOf = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
/** A fixed 32-byte key: `first`, `first + 1`, ... A real handshake makes a fresh one. */
const fixed = (first: number) => Buffer.from(Array.from({ length: 32 }, (_, i) => (first + i) & 0xff));
const frame = (kind: number, body: string | Uint8Array = '') => Buffer.concat([Buffer.of(kind), typeof body === 'string' ? Buffer.from(body, 'utf8') : body]);

interface Plan {
  name: string;
  use: OrdewellNoiseTranscript['use'];
  room: Buffer;
  bound: Buffer;
  psks: Buffer[];
  /** The phone's key (initiator) for pair and connect; the computer's for push. */
  initStatic: Buffer;
  initRemoteStatic: Buffer;
  respStatic: Buffer;
  respRemoteStatic?: Buffer;
  initEphemeral: Buffer;
  respEphemeral?: Buffer;
  handshakePayloads: Buffer[];
  transport: { sender: 'initiator' | 'responder'; payload: Buffer }[];
}

function protocolOf(use: Plan['use']): string {
  return NOISE_PROTOCOLS[use];
}

function run(plan: Plan): OrdewellNoiseTranscript {
  const prologue = noisePrologue(plan.use, plan.room, plan.bound);
  const parties = {
    initiator: new HandshakeState({
      protocolName: protocolOf(plan.use), initiator: true, prologue, staticKey: plan.initStatic, remoteStatic: plan.initRemoteStatic, psks: plan.psks,
      ephemeral: plan.initEphemeral,
    }),
    responder: new HandshakeState({
      protocolName: protocolOf(plan.use), initiator: false, prologue, staticKey: plan.respStatic, remoteStatic: plan.respRemoteStatic, psks: plan.psks,
      ephemeral: plan.respEphemeral,
    }),
  };
  const messages: OrdewellNoiseTranscript['messages'] = [];
  plan.handshakePayloads.forEach((payload, index) => {
    const sender = index % 2 === 0 ? 'initiator' : 'responder';
    const ciphertext = parties[sender].writeMessage(payload);
    parties[sender === 'initiator' ? 'responder' : 'initiator'].readMessage(ciphertext);
    messages.push({ sender, payload: hexOf(payload), ciphertext: hexOf(ciphertext) });
  });
  const keys: Record<'initiator' | 'responder', HandshakeResult> = { initiator: parties.initiator.finish(), responder: parties.responder.finish() };
  for (const { sender, payload } of plan.transport) {
    const cipher = keys[sender].send;
    if (!cipher) throw new Error(`${plan.name}: the ${sender} cannot send`);
    const ciphertext = cipher.encryptWithAd(new Uint8Array(0), payload);
    if (payload[0] === FRAME_KIND.rekey) cipher.rekey();
    messages.push({ sender, payload: hexOf(payload), ciphertext: hexOf(ciphertext) });
  }
  return {
    name: plan.name,
    use: plan.use,
    protocol_name: protocolOf(plan.use),
    room: hexOf(plan.room),
    bound: hexOf(plan.bound),
    prologue: hexOf(prologue),
    psks: plan.psks.map(hexOf),
    init_static: hexOf(plan.initStatic),
    init_ephemeral: hexOf(plan.initEphemeral),
    init_remote_static: hexOf(plan.initRemoteStatic),
    resp_static: hexOf(plan.respStatic),
    ...(plan.respEphemeral ? { resp_ephemeral: hexOf(plan.respEphemeral) } : {}),
    ...(plan.respRemoteStatic ? { resp_remote_static: hexOf(plan.respRemoteStatic) } : {}),
    handshake_hash: hexOf(keys.initiator.handshakeHash),
    messages,
  };
}

/** The first message of `plan` as written with something changed: another psk, prologue or key. */
function firstMessage(plan: Plan): Buffer {
  return new HandshakeState({
    protocolName: protocolOf(plan.use), initiator: true, prologue: noisePrologue(plan.use, plan.room, plan.bound), staticKey: plan.initStatic,
    remoteStatic: plan.initRemoteStatic, psks: plan.psks, ephemeral: plan.initEphemeral,
  }).writeMessage(plan.handshakePayloads[0]);
}

export function makeOrdewellVectors(wire: WireVectors): unknown {
  const room = raw(wire.keys.computerRelay.public);
  const phoneRelay = raw(wire.keys.phoneRelay.public);
  const computerNoise = { privateKey: raw(wire.keys.computerNoise.private), publicKey: raw(wire.keys.computerNoise.public) };
  const phoneNoise = { privateKey: raw(wire.keys.phoneNoise.private), publicKey: raw(wire.keys.phoneNoise.public) };
  const pending = wire.pendingPairing.valid[0].decoded;
  // Keys no party holds, for the refusals: derived from fixed scalars, so the file is the same each time it is made.
  const stranger = (first: number) => ({ privateKey: fixed(first), publicKey: x25519PublicKey(fixed(first)) });

  const pairPlan: Plan = {
    name: 'pair', use: 'pair', room, bound: raw(pending.id), psks: [raw(pending.secret)],
    initStatic: phoneNoise.privateKey, initRemoteStatic: computerNoise.publicKey, respStatic: computerNoise.privateKey,
    initEphemeral: fixed(0x10), respEphemeral: fixed(0x60),
    handshakePayloads: [phoneRelay, Buffer.alloc(0)],
    transport: [
      { sender: 'initiator', payload: frame(FRAME_KIND.end, JSON.stringify({ v: 1, name: 'Alex’s iPhone' })) },
      { sender: 'responder', payload: frame(FRAME_KIND.end, 'paired') },
    ],
  };
  const connectPlan: Plan = {
    name: 'connect', use: 'connect', room, bound: phoneRelay, psks: [],
    initStatic: phoneNoise.privateKey, initRemoteStatic: computerNoise.publicKey, respStatic: computerNoise.privateKey,
    initEphemeral: fixed(0x50), respEphemeral: fixed(0x70),
    handshakePayloads: [phoneRelay, Buffer.alloc(0)],
    transport: [
      { sender: 'initiator', payload: frame(FRAME_KIND.end, 'first') },
      { sender: 'initiator', payload: frame(FRAME_KIND.end, 'second') },
      { sender: 'initiator', payload: frame(FRAME_KIND.more, 'one message, ') },
      { sender: 'initiator', payload: frame(FRAME_KIND.end, 'in two frames') },
      { sender: 'responder', payload: frame(FRAME_KIND.end, 'reply') },
      { sender: 'initiator', payload: frame(FRAME_KIND.rekey) },
      { sender: 'initiator', payload: frame(FRAME_KIND.end, 'after the phone rekeyed') },
      { sender: 'responder', payload: frame(FRAME_KIND.rekey) },
      { sender: 'responder', payload: frame(FRAME_KIND.end, 'after the computer rekeyed') },
      { sender: 'initiator', payload: frame(FRAME_KIND.end, '') },
    ],
  };
  const pushPlan: Plan = {
    name: 'push', use: 'push', room, bound: phoneRelay, psks: [],
    initStatic: computerNoise.privateKey, initRemoteStatic: phoneNoise.publicKey,
    respStatic: phoneNoise.privateKey, respRemoteStatic: computerNoise.publicKey,
    initEphemeral: fixed(0xa0),
    handshakePayloads: [Buffer.from(encodePushNotice(wire.pushNotice.valid[0].decoded), 'utf8')],
    transport: [],
  };
  const transcripts = [run(pairPlan), run(connectPlan), run(pushPlan)];
  const [pair, connect, push] = transcripts;
  const sent = (transcript: OrdewellNoiseTranscript, index: number) => Buffer.from(transcript.messages[index].ciphertext, 'hex');
  const withBytes = (message: Buffer, at: number, bytes: Buffer) => {
    const changed = Buffer.from(message);
    bytes.copy(changed, at);
    return changed;
  };
  const flipLast = (message: Buffer) => withBytes(message, message.length - 1, Buffer.of(message[message.length - 1] ^ 0x01));
  const ORDER_8 = Buffer.from('e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800', 'hex');
  const ZERO = Buffer.alloc(32);
  const otherComputer = stranger(0xc0);
  const otherPhone = stranger(0xd0);

  // The connect transcript's frames, by index into its messages: 0 and 1 are the handshake.
  const c = (index: number) => sent(connect, index).toString('hex');
  /** The phone's first frame after the handshake, carrying `plain`. */
  const firstFrame = (plain: Buffer): string => {
    const keys = new HandshakeState({
      protocolName: NOISE_PROTOCOLS.connect, initiator: true, prologue: noisePrologue('connect', room, phoneRelay), staticKey: phoneNoise.privateKey,
      remoteStatic: computerNoise.publicKey, ephemeral: connectPlan.initEphemeral,
    });
    keys.writeMessage(phoneRelay);
    keys.readMessage(sent(connect, 1));
    return (keys.finish().send as NonNullable<HandshakeResult['send']>).encryptWithAd(new Uint8Array(0), plain).toString('hex');
  };

  const refusals: OrdewellNoiseRefusal[] = [
    { name: 'a pairing message made with another secret', transcript: 'pair', party: 'responder', error: 'decrypt',
      received: [firstMessage({ ...pairPlan, psks: [fixed(0x01)] }).toString('hex')] },
    { name: 'a pairing message made for another pairing id', transcript: 'pair', party: 'responder', error: 'decrypt',
      received: [firstMessage({ ...pairPlan, bound: Buffer.alloc(16, 0xee) }).toString('hex')] },
    { name: 'a pairing reply the phone did not expect', transcript: 'pair', party: 'initiator', error: 'decrypt',
      received: [flipLast(sent(pair, 1)).toString('hex')] },
    { name: 'a first message made for another computer\'s static key', transcript: 'connect', party: 'responder', error: 'decrypt',
      received: [firstMessage({ ...connectPlan, initRemoteStatic: otherComputer.publicKey }).toString('hex')] },
    { name: 'a first message made for another room', transcript: 'connect', party: 'responder', error: 'decrypt',
      received: [firstMessage({ ...connectPlan, room: Buffer.alloc(32, 0xee) }).toString('hex')] },
    { name: 'a first message whose ephemeral key is all zeros', transcript: 'connect', party: 'responder', error: 'low-order',
      received: [withBytes(sent(connect, 0), 0, ZERO).toString('hex')] },
    { name: 'a first message whose ephemeral key is a point of order 8', transcript: 'connect', party: 'responder', error: 'low-order',
      received: [withBytes(sent(connect, 0), 0, ORDER_8).toString('hex')] },
    { name: 'a first message cut short inside the static key', transcript: 'connect', party: 'responder', error: 'short',
      received: [sent(connect, 0).subarray(0, 60).toString('hex')] },
    { name: 'a first message with its last byte changed', transcript: 'connect', party: 'responder', error: 'decrypt',
      received: [flipLast(sent(connect, 0)).toString('hex')] },
    { name: 'a reply with its last byte changed', transcript: 'connect', party: 'initiator', error: 'decrypt',
      received: [flipLast(sent(connect, 1)).toString('hex')] },
    { name: 'a replayed frame', transcript: 'connect', party: 'responder', error: 'decrypt', received: [c(0), c(2), c(2)] },
    { name: 'frames out of order', transcript: 'connect', party: 'responder', error: 'decrypt', received: [c(0), c(3)] },
    { name: 'a frame missing its last byte', transcript: 'connect', party: 'responder', error: 'decrypt',
      received: [c(0), sent(connect, 2).subarray(0, sent(connect, 2).length - 1).toString('hex')] },
    { name: 'a frame of 16 bytes, too short for a kind and a tag', transcript: 'connect', party: 'responder', error: 'short',
      received: [c(0), sent(connect, 2).subarray(0, 16).toString('hex')] },
    { name: 'a frame after a REKEY frame that was dropped', transcript: 'connect', party: 'responder', error: 'decrypt',
      received: [c(0), c(2), c(3), c(4), c(5), c(8)] },
    { name: 'a frame of an unknown kind', transcript: 'connect', party: 'responder', error: 'bad-frame', received: [c(0), firstFrame(frame(0x07, 'what is this'))] },
    { name: 'a piece with more to follow and nothing in it', transcript: 'connect', party: 'responder', error: 'bad-frame', received: [c(0), firstFrame(frame(FRAME_KIND.more))] },
    { name: 'a push sealed for another phone', transcript: 'push', party: 'responder', error: 'decrypt',
      received: [firstMessage({ ...pushPlan, initRemoteStatic: otherPhone.publicKey }).toString('hex')] },
    { name: 'a push sealed by another computer', transcript: 'push', party: 'responder', error: 'decrypt',
      received: [firstMessage({ ...pushPlan, initStatic: otherComputer.privateKey }).toString('hex')] },
    { name: 'a push whose ephemeral key is all zeros', transcript: 'push', party: 'responder', error: 'low-order',
      received: [withBytes(sent(push, 0), 0, ZERO).toString('hex')] },
  ];

  return {
    about: 'Ordewell\'s own Noise transcripts (ADR-0088), made by this implementation from the test keys in ../wire.json and fixed ephemerals. See protocol/README.md.',
    transcripts,
    refusals,
  };
}
