/**
 * A Noise transport session over the relay's DATA frames (ADR-0088): one
 * Noise message per DATA frame, in order, each at most 65535 bytes. The nonce
 * is implicit, so a frame dropped, replayed, reordered, changed or cut short
 * fails its AEAD check, and the first failure ends the session: there is no
 * resynchronising, the phone handshakes again.
 *
 * Each decrypted frame starts with one byte of kind:
 *
 * - `0x01` END: the last (or only) piece of one application message.
 * - `0x02` MORE: a piece, never empty, with more of the same message to follow.
 * - `0x03` REKEY: no body. The sender rekeys its sending CipherState right
 *   after this frame, and the receiver its receiving one right after
 *   decrypting it (Noise rev 34, section 11.3), so later frames are under the
 *   new key.
 */
import { MAX_MESSAGE_BYTES, NoiseError, TAGLEN } from './crypto';
import type { CipherState, HandshakeResult } from './state';

export const FRAME_KIND = { end: 0x01, more: 0x02, rekey: 0x03 } as const;

/** The most application bytes one frame carries: a Noise message, less the tag and the kind byte. */
export const MAX_FRAME_BODY = MAX_MESSAGE_BYTES - TAGLEN - 1;

export interface SessionOptions {
  /** Frames sent under one key before the session rekeys by itself. Default 2^20. */
  rekeyEvery?: number;
  /** The longest application message a peer may send, reassembled. Default 16 MiB. */
  maxMessageBytes?: number;
}

const EMPTY = new Uint8Array(0);

/** Decrypts one frame to its kind byte and body, or refuses it. A REKEY frame rekeys `receiver` after it. */
export function openFrame(receiver: CipherState, frame: Uint8Array): Buffer {
  if (frame.length > MAX_MESSAGE_BYTES) throw new NoiseError('too-large', `a frame of ${frame.length} bytes`);
  if (frame.length < TAGLEN + 1) throw new NoiseError('short', `a frame of ${frame.length} bytes`);
  const plain = receiver.decryptWithAd(EMPTY, frame);
  const kind = plain[0];
  if (kind === FRAME_KIND.rekey) {
    if (plain.length !== 1) throw new NoiseError('bad-frame', 'a REKEY frame with a body');
    receiver.rekey();
  } else if (kind === FRAME_KIND.more) {
    // No limit on a message's length would ever count these, and no sender makes one.
    if (plain.length === 1) throw new NoiseError('bad-frame', 'a MORE frame with nothing in it');
  } else if (kind !== FRAME_KIND.end) throw new NoiseError('bad-frame', `a frame of kind ${kind}`);
  return plain;
}

export class NoiseSession {
  readonly handshakeHash: Buffer;
  /** The peer's static public key, as the handshake proved it. */
  readonly remoteStatic: Buffer | undefined;
  private sender: CipherState | undefined;
  private receiver: CipherState | undefined;
  private readonly rekeyEvery: number;
  private readonly maxMessageBytes: number;
  private sentUnderKey = 0;
  private pieces: Buffer[] = [];
  private pieceBytes = 0;
  private confirmed = false;
  private closed = false;

  constructor(keys: HandshakeResult, options: SessionOptions = {}) {
    this.handshakeHash = keys.handshakeHash;
    this.remoteStatic = keys.remoteStatic;
    this.sender = keys.send;
    this.receiver = keys.receive;
    this.rekeyEvery = options.rekeyEvery ?? 2 ** 20;
    this.maxMessageBytes = options.maxMessageBytes ?? 16 * 1024 * 1024;
  }

  /**
   * Whether a frame from the peer has decrypted. A first handshake message
   * can be replayed by whoever recorded it, so nothing is acted on until this
   * is true (ADR-0088): a replay cannot make a transport frame.
   */
  get peerConfirmed(): boolean {
    return this.confirmed;
  }

  /** The frames that carry `message`, each one DATA payload, to send in this order. */
  send(message: Uint8Array): Buffer[] {
    const frames: Buffer[] = [];
    let at = 0;
    do {
      const body = message.subarray(at, at + MAX_FRAME_BODY);
      at += body.length;
      if (this.sentUnderKey >= this.rekeyEvery) frames.push(this.rekey());
      frames.push(this.seal(at < message.length ? FRAME_KIND.more : FRAME_KIND.end, body));
    } while (at < message.length);
    return frames;
  }

  /** A REKEY frame; this side's sending key changes right after it. */
  rekey(): Buffer {
    const frame = this.seal(FRAME_KIND.rekey, EMPTY);
    this.sendKey().rekey();
    this.sentUnderKey = 0;
    return frame;
  }

  /**
   * Reads one frame: the whole application message once its last piece
   * arrives, else undefined. Any refusal closes the session before it throws.
   */
  receive(frame: Uint8Array): Buffer | undefined {
    const receiver = this.receiveKey();
    try {
      const plain = openFrame(receiver, frame);
      this.confirmed = true;
      const kind = plain[0];
      const body = plain.subarray(1);
      if (kind === FRAME_KIND.rekey) return undefined;
      this.pieceBytes += body.length;
      if (this.pieceBytes > this.maxMessageBytes) throw new NoiseError('too-large', `a message past ${this.maxMessageBytes} bytes`);
      this.pieces.push(body);
      if (kind === FRAME_KIND.more) return undefined;
      const message = Buffer.concat(this.pieces);
      this.pieces = [];
      this.pieceBytes = 0;
      return message;
    } catch (err) {
      this.close();
      throw err;
    }
  }

  /** Forgets both keys; every later call is refused. */
  close(): void {
    this.closed = true;
    this.sender?.wipe();
    this.receiver?.wipe();
    this.sender = undefined;
    this.receiver = undefined;
    this.pieces = [];
  }

  private seal(kind: number, body: Uint8Array): Buffer {
    const sender = this.sendKey();
    const plain = Buffer.alloc(body.length + 1);
    plain[0] = kind;
    plain.set(body, 1);
    const frame = sender.encryptWithAd(EMPTY, plain);
    this.sentUnderKey += 1;
    return frame;
  }

  private sendKey(): CipherState {
    if (this.closed) throw new NoiseError('state', 'the session is closed');
    if (!this.sender) throw new NoiseError('state', 'this side only receives');
    return this.sender;
  }

  private receiveKey(): CipherState {
    if (this.closed) throw new NoiseError('state', 'the session is closed');
    if (!this.receiver) throw new NoiseError('state', 'this side only sends');
    return this.receiver;
  }
}
