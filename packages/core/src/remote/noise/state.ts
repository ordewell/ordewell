/**
 * Noise rev 34's CipherState, SymmetricState and HandshakeState (section 5),
 * for the patterns ADR-0088 uses and the two the published vectors pair them
 * with. Nothing here knows Ordewell's prologues or payloads.
 */
import {
  DHLEN, HASHLEN, MAX_MESSAGE_BYTES, NoiseError, TAGLEN, decrypt, dh, encrypt, generateX25519, hash, hkdf, x25519PublicKey,
} from './crypto';

const MAX_NONCE = 2n ** 64n - 1n;
const EMPTY = new Uint8Array(0);

export class CipherState {
  private key: Buffer | undefined;
  private nonce = 0n;

  initializeKey(key: Buffer | undefined): void {
    this.key = key;
    this.nonce = 0n;
  }

  hasKey(): boolean {
    return this.key !== undefined;
  }

  encryptWithAd(ad: Uint8Array, plaintext: Uint8Array): Buffer {
    if (!this.key) return Buffer.from(plaintext);
    // 2^64-1 is reserved for rekey (section 5.1).
    if (this.nonce >= MAX_NONCE) throw new NoiseError('nonce-exhausted', 'no nonce is left for this key');
    const ciphertext = encrypt(this.key, this.nonce, ad, plaintext);
    this.nonce += 1n;
    return ciphertext;
  }

  /** The nonce advances only when the message decrypts, so a forged one cannot desynchronise the stream. */
  decryptWithAd(ad: Uint8Array, ciphertext: Uint8Array): Buffer {
    if (!this.key) return Buffer.from(ciphertext);
    if (this.nonce >= MAX_NONCE) throw new NoiseError('nonce-exhausted', 'no nonce is left for this key');
    const plaintext = decrypt(this.key, this.nonce, ad, ciphertext);
    this.nonce += 1n;
    return plaintext;
  }

  /** Section 4.2's default REKEY: the first 32 bytes of encrypting 32 zeros at nonce 2^64-1. The nonce stays. */
  rekey(): void {
    if (!this.key) throw new NoiseError('state', 'rekey before a key');
    this.key = encrypt(this.key, MAX_NONCE, EMPTY, Buffer.alloc(32)).subarray(0, 32);
  }

  wipe(): void {
    this.key?.fill(0);
    this.key = undefined;
  }
}

class SymmetricState {
  readonly cipher = new CipherState();
  chainingKey: Buffer;
  h: Buffer;

  constructor(protocolName: string) {
    const name = Buffer.from(protocolName, 'ascii');
    this.h = name.length <= HASHLEN ? Buffer.concat([name, Buffer.alloc(HASHLEN - name.length)]) : hash(name);
    this.chainingKey = Buffer.from(this.h);
  }

  mixKey(input: Uint8Array): void {
    const [chainingKey, key] = hkdf(this.chainingKey, input, 2);
    this.chainingKey = chainingKey;
    this.cipher.initializeKey(key);
  }

  mixHash(data: Uint8Array): void {
    this.h = hash(this.h, data);
  }

  mixKeyAndHash(input: Uint8Array): void {
    const [chainingKey, forHash, key] = hkdf(this.chainingKey, input, 3);
    this.chainingKey = chainingKey;
    this.mixHash(forHash);
    this.cipher.initializeKey(key);
  }

  encryptAndHash(plaintext: Uint8Array): Buffer {
    const ciphertext = this.cipher.encryptWithAd(this.h, plaintext);
    this.mixHash(ciphertext);
    return ciphertext;
  }

  decryptAndHash(ciphertext: Uint8Array): Buffer {
    const plaintext = this.cipher.decryptWithAd(this.h, ciphertext);
    this.mixHash(ciphertext);
    return plaintext;
  }

  split(): [CipherState, CipherState] {
    const [first, second] = hkdf(this.chainingKey, EMPTY, 2);
    const one = new CipherState();
    const two = new CipherState();
    one.initializeKey(first);
    two.initializeKey(second);
    this.chainingKey.fill(0);
    this.cipher.wipe();
    return [one, two];
  }
}

type Token = 'e' | 's' | 'ee' | 'es' | 'se' | 'ss' | 'psk';

interface Pattern {
  /** The pre-messages: which static keys each side knows of the other before the first message. */
  initiatorPre: 's' | '';
  responderPre: 's' | '';
  messages: Token[][];
  oneWay: boolean;
}

/** The base patterns of section 7, with psk modifiers applied by name. */
const BASE_PATTERNS: Record<string, Pattern> = {
  NN: { initiatorPre: '', responderPre: '', messages: [['e'], ['e', 'ee']], oneWay: false },
  KN: { initiatorPre: 's', responderPre: '', messages: [['e'], ['e', 'ee', 'se']], oneWay: false },
  IK: { initiatorPre: '', responderPre: 's', messages: [['e', 'es', 's', 'ss'], ['e', 'ee', 'se']], oneWay: false },
  K: { initiatorPre: 's', responderPre: 's', messages: [['e', 'es', 'ss']], oneWay: true },
};

const PROTOCOL_NAME = /^Noise_([A-Z]+)((?:psk\d)(?:\+psk\d)*)?_25519_AESGCM_SHA256$/;

function patternOf(protocolName: string): Pattern & { psks: number } {
  const match = PROTOCOL_NAME.exec(protocolName);
  const base = match ? BASE_PATTERNS[match[1]] : undefined;
  if (!match || !base) throw new NoiseError('unsupported', `protocol ${JSON.stringify(protocolName)}`);
  const messages = base.messages.map((tokens) => [...tokens]);
  const modifiers = match[2] ? match[2].split('+') : [];
  for (const modifier of modifiers) {
    const at = Number(modifier.slice(3));
    // psk0 goes first in the first message; pskN last in the Nth (section 9.2).
    if (at === 0) messages[0].unshift('psk');
    else if (at <= messages.length) messages[at - 1].push('psk');
    else throw new NoiseError('unsupported', `protocol ${JSON.stringify(protocolName)}`);
  }
  return { ...base, messages, psks: modifiers.length };
}

export interface HandshakeOptions {
  protocolName: string;
  initiator: boolean;
  prologue: Uint8Array;
  /** This side's X25519 static private key, where the pattern has one. */
  staticKey?: Uint8Array;
  /** The peer's static public key, where the pattern gives it before the first message. */
  remoteStatic?: Uint8Array;
  psks?: Uint8Array[];
  /** A fixed ephemeral private key, for vectors only: every real handshake makes a fresh one. */
  ephemeral?: Uint8Array;
}

export interface HandshakeResult {
  /** The CipherState this side encrypts with. Undefined for the responder of a one-way pattern. */
  send: CipherState | undefined;
  /** The CipherState this side decrypts with. Undefined for the initiator of a one-way pattern. */
  receive: CipherState | undefined;
  handshakeHash: Buffer;
  /** The peer's static public key, as the handshake proved or was given it. */
  remoteStatic: Buffer | undefined;
}

export class HandshakeState {
  private readonly symmetric: SymmetricState;
  private readonly pattern: Pattern;
  private readonly initiator: boolean;
  private readonly staticKey: { privateKey: Buffer; publicKey: Buffer } | undefined;
  private ephemeral: { privateKey: Buffer; publicKey: Buffer } | undefined;
  private readonly fixedEphemeral: Uint8Array | undefined;
  private remoteStatic: Buffer | undefined;
  private remoteEphemeral: Buffer | undefined;
  private readonly psks: Buffer[];
  private readonly psk: boolean;
  private index = 0;
  private failed = false;
  private result: HandshakeResult | undefined;

  constructor(options: HandshakeOptions) {
    const pattern = patternOf(options.protocolName);
    this.pattern = pattern;
    this.initiator = options.initiator;
    this.symmetric = new SymmetricState(options.protocolName);
    this.symmetric.mixHash(options.prologue);
    this.psks = (options.psks ?? []).map((psk) => Buffer.from(psk));
    this.psk = pattern.psks > 0;
    if (this.psks.length !== pattern.psks || this.psks.some((psk) => psk.length !== 32)) {
      throw new NoiseError('bad-key', `${options.protocolName} takes ${pattern.psks} psk of 32 bytes`);
    }
    if (options.staticKey) {
      const privateKey = Buffer.from(options.staticKey);
      this.staticKey = { privateKey, publicKey: x25519PublicKey(privateKey) };
    }
    this.fixedEphemeral = options.ephemeral;
    if (options.remoteStatic) {
      if (options.remoteStatic.length !== DHLEN) throw new NoiseError('bad-key', 'the peer static key is not 32 bytes');
      this.remoteStatic = Buffer.from(options.remoteStatic);
    }

    const ownPre = this.initiator ? pattern.initiatorPre : pattern.responderPre;
    const peerPre = this.initiator ? pattern.responderPre : pattern.initiatorPre;
    if (ownPre && !this.staticKey) throw new NoiseError('state', `${options.protocolName} needs this side's static key`);
    if (peerPre && !this.remoteStatic) throw new NoiseError('state', `${options.protocolName} needs the peer's static key`);
    const needsStatic = pattern.messages.some((tokens, at) => tokens.includes('s') && (at % 2 === 0) === this.initiator);
    if (needsStatic && !this.staticKey) throw new NoiseError('state', `${options.protocolName} needs this side's static key`);
    // Pre-messages are hashed initiator first (section 5.3).
    const initiatorKey = this.initiator ? this.staticKey?.publicKey : this.remoteStatic;
    const responderKey = this.initiator ? this.remoteStatic : this.staticKey?.publicKey;
    if (pattern.initiatorPre && initiatorKey) this.symmetric.mixHash(initiatorKey);
    if (pattern.responderPre && responderKey) this.symmetric.mixHash(responderKey);
  }

  /** Whether the next message is this side's to write. */
  get writing(): boolean {
    return (this.index % 2 === 0) === this.initiator;
  }

  /** The peer's static public key, once given or read: what a responder checks before it answers. */
  get peerStatic(): Buffer | undefined {
    return this.remoteStatic;
  }

  get complete(): boolean {
    return this.result !== undefined;
  }

  writeMessage(payload: Uint8Array): Buffer {
    this.checkTurn(true);
    return this.guard(() => {
      const parts: Buffer[] = [];
      for (const token of this.pattern.messages[this.index]) {
        switch (token) {
          case 'e': {
            this.ephemeral = this.fixedEphemeral
              ? { privateKey: Buffer.from(this.fixedEphemeral), publicKey: x25519PublicKey(this.fixedEphemeral) }
              : generateX25519();
            parts.push(this.ephemeral.publicKey);
            this.symmetric.mixHash(this.ephemeral.publicKey);
            if (this.psk) this.symmetric.mixKey(this.ephemeral.publicKey);
            break;
          }
          case 's':
            parts.push(this.symmetric.encryptAndHash(this.ownStatic().publicKey));
            break;
          case 'psk':
            this.symmetric.mixKeyAndHash(this.nextPsk());
            break;
          default:
            this.symmetric.mixKey(this.agree(token));
        }
      }
      parts.push(this.symmetric.encryptAndHash(payload));
      const message = Buffer.concat(parts);
      if (message.length > MAX_MESSAGE_BYTES) throw new NoiseError('too-large', `a handshake message of ${message.length} bytes`);
      this.advance();
      return message;
    });
  }

  readMessage(message: Uint8Array): Buffer {
    this.checkTurn(false);
    return this.guard(() => {
      if (message.length > MAX_MESSAGE_BYTES) throw new NoiseError('too-large', `a handshake message of ${message.length} bytes`);
      let at = 0;
      const take = (length: number): Buffer => {
        if (message.length - at < length) throw new NoiseError('short', `handshake message ${this.index + 1} is truncated`);
        const part = Buffer.from(message.subarray(at, at + length));
        at += length;
        return part;
      };
      for (const token of this.pattern.messages[this.index]) {
        switch (token) {
          case 'e': {
            this.remoteEphemeral = take(DHLEN);
            this.symmetric.mixHash(this.remoteEphemeral);
            if (this.psk) this.symmetric.mixKey(this.remoteEphemeral);
            break;
          }
          case 's': {
            const sealed = take(this.symmetric.cipher.hasKey() ? DHLEN + TAGLEN : DHLEN);
            this.remoteStatic = this.symmetric.decryptAndHash(sealed);
            break;
          }
          case 'psk':
            this.symmetric.mixKeyAndHash(this.nextPsk());
            break;
          default:
            this.symmetric.mixKey(this.agree(token));
        }
      }
      const rest = message.subarray(at);
      if (this.symmetric.cipher.hasKey() && rest.length < TAGLEN) throw new NoiseError('short', `handshake message ${this.index + 1} is truncated`);
      const payload = this.symmetric.decryptAndHash(rest);
      this.advance();
      return payload;
    });
  }

  /** The split CipherStates and the handshake hash, once the last message is written or read. */
  finish(): HandshakeResult {
    if (!this.result) throw new NoiseError('state', 'the handshake is not complete');
    return this.result;
  }

  private checkTurn(write: boolean): void {
    if (this.failed) throw new NoiseError('state', 'the handshake already failed');
    if (this.result) throw new NoiseError('state', 'the handshake is complete');
    if (this.writing !== write) throw new NoiseError('state', write ? 'it is the peer\'s turn to write' : 'it is this side\'s turn to write');
  }

  /** A handshake that failed once stays failed: section 5.3 allows no retry with the same state. */
  private guard<T>(step: () => T): T {
    try {
      return step();
    } catch (err) {
      this.failed = true;
      this.wipe();
      throw err;
    }
  }

  private agree(token: Token): Buffer {
    const ownEphemeral = () => this.need(this.ephemeral?.privateKey, 'own ephemeral');
    const peerEphemeral = () => this.need(this.remoteEphemeral, 'peer ephemeral');
    const peerStatic = () => this.need(this.remoteStatic, 'peer static');
    const own = () => this.ownStatic().privateKey;
    switch (token) {
      case 'ee':
        return dh(ownEphemeral(), peerEphemeral());
      case 'ss':
        return dh(own(), peerStatic());
      // "es" is the initiator's ephemeral with the responder's static; "se" the reverse.
      case 'es':
        return this.initiator ? dh(ownEphemeral(), peerStatic()) : dh(own(), peerEphemeral());
      case 'se':
        return this.initiator ? dh(own(), peerEphemeral()) : dh(ownEphemeral(), peerStatic());
      default:
        throw new NoiseError('state', `token ${token}`);
    }
  }

  private ownStatic(): { privateKey: Buffer; publicKey: Buffer } {
    if (!this.staticKey) throw new NoiseError('state', 'no static key on this side');
    return this.staticKey;
  }

  private need(key: Buffer | undefined, what: string): Buffer {
    if (!key) throw new NoiseError('state', `no ${what} key`);
    return key;
  }

  private nextPsk(): Buffer {
    const psk = this.psks.shift();
    if (!psk) throw new NoiseError('state', 'no psk left');
    return psk;
  }

  private advance(): void {
    this.index += 1;
    if (this.index < this.pattern.messages.length) return;
    const handshakeHash = Buffer.from(this.symmetric.h);
    const [initiatorSends, responderSends] = this.symmetric.split();
    const oneWay = this.pattern.oneWay;
    this.result = {
      send: this.initiator ? initiatorSends : oneWay ? undefined : responderSends,
      receive: this.initiator ? (oneWay ? undefined : responderSends) : initiatorSends,
      handshakeHash,
      remoteStatic: this.remoteStatic,
    };
    this.wipeEphemeral();
  }

  private wipeEphemeral(): void {
    this.ephemeral?.privateKey.fill(0);
    this.ephemeral = undefined;
  }

  private wipe(): void {
    this.wipeEphemeral();
    this.symmetric.cipher.wipe();
    this.symmetric.chainingKey.fill(0);
  }
}
