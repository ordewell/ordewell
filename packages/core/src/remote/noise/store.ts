/**
 * The files every daemon on a computer shares under `~/.ordewell/e2e/`
 * (ADR-0088): the computer's identity, its paired phones and the one pending
 * pairing. The directory is 0700 and each file 0600. Nothing is cached but the
 * identity, which never changes once made: the phones and the pairing are read
 * from disk on every call, so a Remove or a pairing another daemon consumed is
 * seen at once.
 */
import { closeSync, linkSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { globalDataDir } from '../../utils/globalDataDir';
import { ensurePrivateDir, writePrivateFile } from '../../utils/privateFile';
import { RELAY_LIMITS, fromBase64url, toBase64url } from '../relay/codec';
import {
  type ComputerIdentity, type PairedPhone, type PendingPairing, DEVICES_FILE, E2E_DIR, IDENTITY_FILE, PAIRING_DIR, checkPendingPairing,
  decodeComputerIdentity, decodePairedPhones, decodePendingPairing, encodeComputerIdentity, encodePairedPhones, encodePendingPairing,
} from '../relay/records';
import { generateEd25519, generateX25519, sameBytes } from './crypto';

const PAIRING_SUFFIX = '.json';

export class E2eStore {
  private cachedIdentity: ComputerIdentity | undefined;

  /** `dir` is `~/.ordewell/e2e` unless a caller names another. */
  constructor(readonly dir: string = join(globalDataDir(), E2E_DIR)) {}

  /**
   * The computer's two key pairs, made on first use. Made under a fresh name
   * and linked into place, so two daemons starting at once agree on one
   * identity, and none reads a half-written one. A file that does not decode
   * is refused, never replaced: phones were paired with the keys in it.
   */
  identity(): ComputerIdentity {
    if (this.cachedIdentity) return this.cachedIdentity;
    const file = join(this.dir, IDENTITY_FILE);
    let text = readIfThere(file);
    if (text === undefined) {
      makeOnce(file, makeIdentity());
      text = readFileSync(file, 'utf8');
    }
    const decoded = decodeComputerIdentity(text);
    if (!decoded.ok) throw new Error(`${file} is not a valid identity file (${decoded.error})`);
    this.cachedIdentity = decoded.value;
    return decoded.value;
  }

  /** The paired phones, read from devices.json now. A damaged file throws: every handshake is then refused. */
  phones(): PairedPhone[] {
    const file = join(this.dir, DEVICES_FILE);
    const text = readIfThere(file);
    if (text === undefined) return [];
    const decoded = decodePairedPhones(text);
    if (!decoded.ok) throw new Error(`${file} is not a valid list of phones (${decoded.error})`);
    return decoded.value.phones;
  }

  /** The paired phone with this Noise static key, compared in constant time, or undefined. */
  findPhone(noiseKey: Uint8Array): PairedPhone | undefined {
    let found: PairedPhone | undefined;
    for (const phone of this.phones()) {
      const key = fromBase64url(phone.noise);
      if (key && sameBytes(key, noiseKey)) found = phone;
    }
    return found;
  }

  /** Adds `phone`, replacing one with the same id, Noise key or relay key. */
  addPhone(phone: PairedPhone): void {
    const others = this.phones().filter((p) => p.id !== phone.id && p.noise !== phone.noise && p.relay !== phone.relay);
    if (others.length >= RELAY_LIMITS.maxPhones) throw new Error(`a computer pairs at most ${RELAY_LIMITS.maxPhones} phones`);
    this.writePhones([...others, phone]);
  }

  /** Removes the phone with this id; false when none was paired. */
  removePhone(id: string): boolean {
    const phones = this.phones();
    const kept = phones.filter((phone) => phone.id !== id);
    if (kept.length === phones.length) return false;
    this.writePhones(kept);
    return true;
  }

  /**
   * Starts a pairing valid five minutes from `nowSeconds`, deleting every
   * pending one first, so a new pairing replaces the last whatever the relay
   * does.
   */
  openPairing(nowSeconds: number): PendingPairing {
    const dir = this.pairingDir();
    for (const name of listIfThere(dir)) removeIfThere(join(dir, name));
    const pairing: PendingPairing = {
      v: 1,
      id: toBase64url(randomBytes(16)),
      secret: toBase64url(randomBytes(32)),
      expires: nowSeconds + RELAY_LIMITS.pairingTtlSeconds,
    };
    writePrivateFile(join(dir, `${pairing.id}${PAIRING_SUFFIX}`), encodePendingPairing(pairing));
    return pairing;
  }

  /**
   * The pending pairing a phone may use at `nowSeconds` by this computer's
   * clock, or undefined. One that expired, expires further ahead than a
   * pairing lives, or does not decode, is deleted on the way.
   */
  pendingPairing(nowSeconds: number): PendingPairing | undefined {
    const dir = this.pairingDir();
    let found: PendingPairing | undefined;
    for (const name of listIfThere(dir)) {
      if (!name.endsWith(PAIRING_SUFFIX) || name.startsWith('.')) continue;
      const file = join(dir, name);
      const text = readIfThere(file);
      if (text === undefined) continue;
      const decoded = decodePendingPairing(text);
      const usable = decoded.ok && `${decoded.value.id}${PAIRING_SUFFIX}` === name ? checkPendingPairing(decoded.value, nowSeconds) : undefined;
      if (usable?.ok && !found) found = usable.value;
      else removeIfThere(file);
    }
    return found;
  }

  /**
   * Takes the pending pairing `id` for this process: true for exactly one
   * caller across every daemon on the computer, since a rename of one file
   * succeeds once. The file is gone either way.
   */
  consumePairing(id: string): boolean {
    const dir = this.pairingDir();
    const taken = join(dir, `.${id}.${randomBytes(8).toString('hex')}.taken`);
    try {
      renameSync(join(dir, `${id}${PAIRING_SUFFIX}`), taken);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw err;
    }
    removeIfThere(taken);
    return true;
  }

  private pairingDir(): string {
    const dir = join(this.dir, PAIRING_DIR);
    ensurePrivateDir(this.dir);
    ensurePrivateDir(dir);
    return dir;
  }

  private writePhones(phones: PairedPhone[]): void {
    ensurePrivateDir(this.dir);
    writePrivateFile(join(this.dir, DEVICES_FILE), encodePairedPhones({ v: 1, phones }));
  }
}

function makeIdentity(): string {
  const noise = generateX25519();
  const relay = generateEd25519();
  return encodeComputerIdentity({
    v: 1,
    createdAt: new Date().toISOString(),
    noise: { public: toBase64url(noise.publicKey), private: toBase64url(noise.privateKey) },
    relay: { public: toBase64url(relay.publicKey), private: toBase64url(relay.privateKey) },
  });
}

/** Writes `content` to `file` unless it exists: whoever links first wins, and the rest read theirs. */
function makeOnce(file: string, content: string): void {
  const dir = dirname(file);
  ensurePrivateDir(dir);
  const temp = join(dir, `.${randomBytes(8).toString('hex')}.tmp`);
  const fd = openSync(temp, 'wx', 0o600);
  try {
    writeSync(fd, content);
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(temp, file);
  } catch (err) {
    // EEXIST: another daemon made it first. Anything else is a file system
    // without hard links, where only a file not there yet may be replaced.
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST' && readIfThere(file) === undefined) renameSync(temp, file);
  } finally {
    removeIfThere(temp);
  }
}

function readIfThere(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

function listIfThere(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

function removeIfThere(file: string): void {
  try {
    unlinkSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}
