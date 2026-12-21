/**
 * Runs the Noise vectors in protocol/vectors/noise/ against this
 * implementation. Core's tests call it, and so does
 * scripts/noise-vectors.mjs under Electron, whose node:crypto is BoringSSL:
 * one checker, so both runtimes are held to the same files.
 */
import { NoiseError } from './crypto';
import { noisePrologue } from './handshakes';
import { FRAME_KIND } from './session';
import { type CipherState, type HandshakeResult, HandshakeState } from './state';

/** One entry of the cacophony/snow format, as published.json copies it. */
export interface PublishedNoiseVector {
  source?: string;
  protocol_name: string;
  init_prologue: string;
  init_psks?: string[];
  init_static?: string;
  init_ephemeral: string;
  init_remote_static?: string;
  resp_prologue: string;
  resp_psks?: string[];
  resp_static?: string;
  resp_ephemeral?: string;
  resp_remote_static?: string;
  handshake_hash?: string;
  messages: { payload: string; ciphertext: string }[];
}

const hex = (text: string | undefined): Buffer | undefined => (text === undefined ? undefined : Buffer.from(text, 'hex'));

/**
 * What differs between `vector` and what this implementation computes from
 * its keys, one line each: empty when it matches. The initiator writes the
 * first handshake message and the parties alternate from there, transport
 * messages included, except in a one-way pattern, where the initiator writes
 * every message.
 */
export function checkPublishedNoiseVector(vector: PublishedNoiseVector): string[] {
  const problems: string[] = [];
  try {
    const initiator = new HandshakeState({
      protocolName: vector.protocol_name,
      initiator: true,
      prologue: hex(vector.init_prologue) as Buffer,
      staticKey: hex(vector.init_static),
      remoteStatic: hex(vector.init_remote_static),
      psks: (vector.init_psks ?? []).map((psk) => Buffer.from(psk, 'hex')),
      ephemeral: hex(vector.init_ephemeral),
    });
    const responder = new HandshakeState({
      protocolName: vector.protocol_name,
      initiator: false,
      prologue: hex(vector.resp_prologue) as Buffer,
      staticKey: hex(vector.resp_static),
      remoteStatic: hex(vector.resp_remote_static),
      psks: (vector.resp_psks ?? []).map((psk) => Buffer.from(psk, 'hex')),
      ephemeral: hex(vector.resp_ephemeral),
    });
    let initiatorKeys: HandshakeResult | undefined;
    let responderKeys: HandshakeResult | undefined;
    vector.messages.forEach((message, index) => {
      const payload = Buffer.from(message.payload, 'hex');
      const fromInitiator = !initiatorKeys
        ? initiator.writing
        : initiatorKeys.receive === undefined || index % 2 === 0;
      let ciphertext: Buffer;
      let read: Buffer;
      if (!initiatorKeys || !responderKeys) {
        const [writer, reader] = fromInitiator ? [initiator, responder] : [responder, initiator];
        ciphertext = writer.writeMessage(payload);
        read = reader.readMessage(Buffer.from(message.ciphertext, 'hex'));
        if (initiator.complete && responder.complete) {
          initiatorKeys = initiator.finish();
          responderKeys = responder.finish();
          if (vector.handshake_hash !== undefined) {
            for (const [side, keys] of [['initiator', initiatorKeys], ['responder', responderKeys]] as const) {
              if (keys.handshakeHash.toString('hex') !== vector.handshake_hash) problems.push(`${side}'s handshake hash differs`);
            }
          }
        }
      } else {
        const [writer, reader] = fromInitiator ? [initiatorKeys.send, responderKeys.receive] : [responderKeys.send, initiatorKeys.receive];
        if (!writer || !reader) throw new NoiseError('state', `message ${index + 1} has no CipherState to travel in`);
        ciphertext = writer.encryptWithAd(new Uint8Array(0), payload);
        read = reader.decryptWithAd(new Uint8Array(0), Buffer.from(message.ciphertext, 'hex'));
      }
      if (ciphertext.toString('hex') !== message.ciphertext) problems.push(`message ${index + 1}'s ciphertext differs`);
      if (!read.equals(payload)) problems.push(`message ${index + 1}'s decryption differs`);
    });
  } catch (err) {
    problems.push(err instanceof Error ? err.message : String(err));
  }
  return problems;
}

type Party = 'initiator' | 'responder';

/** One of Ordewell's own transcripts in ordewell.json: an ADR-0088 handshake with fixed keys, then its transport frames. */
export interface OrdewellNoiseTranscript {
  name: string;
  use: 'pair' | 'connect' | 'push';
  protocol_name: string;
  /** The room key, and the pairing id (pair) or the phone's relay key (connect, push), that the prologue binds. */
  room: string;
  bound: string;
  prologue: string;
  psks: string[];
  init_static: string;
  init_ephemeral: string;
  init_remote_static: string;
  resp_static: string;
  resp_ephemeral?: string;
  /** The initiator's static public key where the pattern gives it to the responder before the first message (K). */
  resp_remote_static?: string;
  handshake_hash: string;
  /**
   * Handshake messages first, in the pattern's order, then transport frames.
   * A transport `payload` is the whole decrypted frame: its kind byte, then
   * its body (protocol/README.md).
   */
  messages: { sender: Party; payload: string; ciphertext: string }[];
}

/**
 * A refusal: `party` plays its part of `transcript`, writing what the
 * transcript has it write and reading `received` in place of what it would
 * have read. Every entry but the last is read without error, and the last is
 * refused with `error`.
 */
export interface OrdewellNoiseRefusal {
  name: string;
  transcript: string;
  party: Party;
  received: string[];
  error: string;
}

const other = (party: Party): Party => (party === 'initiator' ? 'responder' : 'initiator');

function handshakeFor(transcript: OrdewellNoiseTranscript, party: Party): HandshakeState {
  const initiator = party === 'initiator';
  return new HandshakeState({
    protocolName: transcript.protocol_name,
    initiator,
    prologue: Buffer.from(transcript.prologue, 'hex'),
    staticKey: hex(initiator ? transcript.init_static : transcript.resp_static),
    remoteStatic: hex(initiator ? transcript.init_remote_static : transcript.resp_remote_static),
    psks: transcript.psks.map((psk) => Buffer.from(psk, 'hex')),
    ephemeral: hex(initiator ? transcript.init_ephemeral : transcript.resp_ephemeral),
  });
}

/** Reads one transport frame as a session would: a REKEY frame rekeys the receiving key after it. */
function readFrame(receiver: CipherState, ciphertext: Buffer): Buffer {
  if (ciphertext.length < 17) throw new NoiseError('short', `a frame of ${ciphertext.length} bytes`);
  const plain = receiver.decryptWithAd(new Uint8Array(0), ciphertext);
  const kind = plain[0];
  if (kind === FRAME_KIND.rekey && plain.length === 1) receiver.rekey();
  else if (kind !== FRAME_KIND.end && kind !== FRAME_KIND.more) throw new NoiseError('bad-frame', `a frame of kind ${kind}`);
  return plain;
}

function sendFrame(sender: CipherState, payload: Buffer): Buffer {
  const frame = sender.encryptWithAd(new Uint8Array(0), payload);
  if (payload[0] === FRAME_KIND.rekey) sender.rekey();
  return frame;
}

/** What differs between `transcript` and what this implementation computes, one line each: empty when it matches. */
export function checkOrdewellNoiseTranscript(transcript: OrdewellNoiseTranscript): string[] {
  const problems: string[] = [];
  try {
    const prologue = noisePrologue(transcript.use, Buffer.from(transcript.room, 'hex'), Buffer.from(transcript.bound, 'hex'));
    if (prologue.toString('hex') !== transcript.prologue) problems.push('the prologue differs');
    const parties = { initiator: handshakeFor(transcript, 'initiator'), responder: handshakeFor(transcript, 'responder') };
    const keys: Partial<Record<Party, HandshakeResult>> = {};
    transcript.messages.forEach((message, index) => {
      const payload = Buffer.from(message.payload, 'hex');
      const ciphertext = Buffer.from(message.ciphertext, 'hex');
      const sender = message.sender;
      const receiver = other(sender);
      let written: Buffer;
      let read: Buffer;
      const sending = keys[sender];
      const receiving = keys[receiver];
      if (!sending || !receiving) {
        written = parties[sender].writeMessage(payload);
        read = parties[receiver].readMessage(ciphertext);
        if (parties.initiator.complete && parties.responder.complete) {
          keys.initiator = parties.initiator.finish();
          keys.responder = parties.responder.finish();
          for (const party of ['initiator', 'responder'] as const) {
            if (keys[party]?.handshakeHash.toString('hex') !== transcript.handshake_hash) problems.push(`the ${party}'s handshake hash differs`);
          }
        }
      } else {
        if (!sending.send || !receiving.receive) throw new NoiseError('state', `message ${index + 1} has no CipherState to travel in`);
        written = sendFrame(sending.send, payload);
        read = readFrame(receiving.receive, ciphertext);
      }
      if (written.toString('hex') !== message.ciphertext) problems.push(`message ${index + 1}'s ciphertext differs`);
      if (!read.equals(payload)) problems.push(`message ${index + 1}'s decryption differs`);
    });
    if (!keys.initiator) problems.push('the handshake did not complete');
  } catch (err) {
    problems.push(err instanceof Error ? err.message : String(err));
  }
  return problems;
}

/** Why `refusal` did not go as it says, or empty when its last entry, and only that, was refused with its code. */
export function checkOrdewellNoiseRefusal(refusal: OrdewellNoiseRefusal, transcripts: readonly OrdewellNoiseTranscript[]): string[] {
  const transcript = transcripts.find((t) => t.name === refusal.transcript);
  if (!transcript) return [`no transcript ${JSON.stringify(refusal.transcript)}`];
  const handshake = handshakeFor(transcript, refusal.party);
  const own = transcript.messages.filter((message) => message.sender === refusal.party);
  let result: HandshakeResult | undefined;
  for (const [index, received] of refusal.received.entries()) {
    const last = index === refusal.received.length - 1;
    try {
      // Write this party's own handshake messages until it is its turn to read.
      while (!result && handshake.writing) {
        handshake.writeMessage(Buffer.from((own.shift() as { payload: string }).payload, 'hex'));
        if (handshake.complete) result = handshake.finish();
      }
      const ciphertext = Buffer.from(received, 'hex');
      if (!result) {
        handshake.readMessage(ciphertext);
        if (handshake.complete) result = handshake.finish();
      } else {
        if (!result.receive) throw new NoiseError('state', 'this party only sends');
        readFrame(result.receive, ciphertext);
      }
    } catch (err) {
      const code = err instanceof NoiseError ? err.code : String(err);
      if (!last) return [`entry ${index + 1} was refused (${code}) before the last`];
      return code === refusal.error ? [] : [`refused with ${code}, not ${refusal.error}`];
    }
  }
  return ['the last entry was not refused'];
}
