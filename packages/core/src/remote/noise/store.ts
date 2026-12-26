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
import { retryRefused, withFileLock } from '../../utils/fileLock';
import { globalDataDir } from '../../utils/globalDataDir';
import { ensurePrivateDir, writePrivateFile } from '../../utils/privateFile';
import { RELAY_LIMITS, fromBase64url, isBase64urlOf, toBase64url } from '../relay/codec';
import {
  type ComputerIdentity, type PairedPhone, type PendingPairing, DEVICES_FILE, E2E_DIR, IDENTITY_FILE, PAIRING_DIR, checkPendingPairing,
  decodeComputerIdentity, decodePairedPhones, decodePendingPairing, encodeComputerIdentity, encodePairedPhones, encodePendingPairing,
} from '../relay/records';
import { NoiseError, generateEd25519, generateX25519, sameBytes } from './crypto';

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

  /**
   * Whether a phone with these keys could be added now: fewer than eight
   * other phones are listed. Another daemon may pair one meanwhile, so
   * {@link addPhone} checks again.
   */
  hasRoomFor(phone: Pick<PairedPhone, 'noise' | 'relay'>): boolean {
    return otherPhones(this.phones(), { id: '', ...phone }).length < RELAY_LIMITS.maxPhones;
  }

  /** Adds `phone`, replacing one with the same id, Noise key or relay key. Refused, as too-many-phones, past eight. */
  addPhone(phone: PairedPhone): void {
    this.changePhones('pair a phone', (phones) => {
      const others = otherPhones(phones, phone);
      if (others.length >= RELAY_LIMITS.maxPhones) throw new NoiseError('too-many-phones', `a computer pairs at most ${RELAY_LIMITS.maxPhones} phones`);
      return [...others, phone];
    });
  }

  /** Removes the phone with this id; false when none was paired. */
  removePhone(id: string): boolean {
    let removed = false;
    this.changePhones('remove a phone', (phones) => {
      const kept = phones.filter((phone) => phone.id !== id);
      removed = kept.length !== phones.length;
      return removed ? kept : undefined;
    });
    return removed;
  }

  /** Keeps `credential` as what a push to the phone with this id needs (ADR-0088, "Push"), in place of the last. False when none is paired. */
  setPush(id: string, credential: string): boolean {
    return this.changePhone(id, 'keep a push credential', (phone) => (phone.push === credential ? undefined : { ...phone, push: credential }));
  }

  /**
   * Forgets that phone's push credential; false when no such phone is paired.
   * With `credential`, only while it is still that one: the push endpoint may
   * refuse the old one just as the phone hands over a new one.
   */
  dropPush(id: string, credential?: string): boolean {
    return this.changePhone(id, 'forget a push credential', ({ push, ...phone }) => (
      push === undefined || (credential !== undefined && push !== credential) ? undefined : phone
    ));
  }

  /**
   * Starts a pairing valid five minutes from `nowSeconds`, deleting every
   * pending one first, so a new pairing replaces the last whatever the relay
   * does. Two daemons opening one at once leave one pairing, the last.
   */
  openPairing(nowSeconds: number): PendingPairing {
    return this.changePairings('open a pairing', (dir) => {
      for (const name of listIfThere(dir)) removeIfThere(join(dir, name));
      const pairing: PendingPairing = {
        v: 1,
        id: toBase64url(randomBytes(16)),
        secret: toBase64url(randomBytes(32)),
        expires: nowSeconds + RELAY_LIMITS.pairingTtlSeconds,
      };
      writePrivateFile(join(dir, `${pairing.id}${PAIRING_SUFFIX}`), encodePendingPairing(pairing));
      return pairing;
    });
  }

  /**
   * The pending pairing a phone may use at `nowSeconds` by this computer's
   * clock, or undefined. One that expired, expires further ahead than a
   * pairing lives, or does not decode, is deleted on the way.
   */
  pendingPairing(nowSeconds: number): PendingPairing | undefined {
    return this.changePairings('read the pending pairing', (dir) => {
      let found: PendingPairing | undefined;
      for (const name of listIfThere(dir)) {
        if (!name.endsWith(PAIRING_SUFFIX) || name.startsWith('.')) continue;
        const file = join(dir, name);
        const text = retryRefused(() => readIfThere(file));
        if (text === undefined) continue;
        const decoded = decodePendingPairing(text);
        const usable = decoded.ok && `${decoded.value.id}${PAIRING_SUFFIX}` === name ? checkPendingPairing(decoded.value, nowSeconds) : undefined;
        if (usable?.ok && !found) found = usable.value;
        else removeIfThere(file);
      }
      return found;
    });
  }

  /**
   * Takes the pending pairing `id` for this process: true for exactly one
   * caller across every daemon on the computer, so one QR code pairs one
   * phone. The file is removed holding pairing.lock, and only the caller
   * whose removal finds it there wins. A rename or removal alone is no claim
   * on Windows: two processes that opened the file before either moved it
   * both see their own move succeed. The file is gone either way. It is also
   * how a code is put away unused: the taker may be who showed it.
   */
  consumePairing(id: string): boolean {
    // It names a file, and the phones API takes it from its caller.
    if (!isBase64urlOf(id, 16)) return false;
    return this.changePairings('take the pending pairing', (dir) => {
      try {
        // A file whose removal is still pending is refused for a moment, then gone: no win.
        retryRefused(() => unlinkSync(join(dir, `${id}${PAIRING_SUFFIX}`)));
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw err;
      }
    });
  }

  /**
   * Runs `change` on the pairing directory holding pairing.lock, beside it,
   * which every daemon takes to look at or change a pairing: a pairing is
   * opened, judged, removed and taken by one process at a time.
   */
  private changePairings<T>(doing: string, change: (dir: string) => T): T {
    const dir = join(this.dir, PAIRING_DIR);
    ensurePrivateDir(this.dir);
    ensurePrivateDir(dir);
    return withFileLock(dir, () => change(dir), doing);
  }

  /** Changes the one phone with this id, or nothing where `change` returns undefined. False when none is paired: a removed phone is never listed again. */
  private changePhone(id: string, doing: string, change: (phone: PairedPhone) => PairedPhone | undefined): boolean {
    let paired = false;
    this.changePhones(doing, (phones) => {
      const phone = phones.find((listed) => listed.id === id);
      paired = phone !== undefined;
      const changed = phone && change(phone);
      return changed && phones.map((listed) => (listed === phone ? changed : listed));
    });
    return paired;
  }

  /**
   * Reads devices.json, hands the list to `change` and writes what it returns
   * (nothing, for undefined), all under devices.json.lock, which every daemon
   * takes for its change. Without it, a write made from a list read before
   * another daemon's Remove would list the removed phone again.
   */
  private changePhones(doing: string, change: (phones: PairedPhone[]) => PairedPhone[] | undefined): void {
    ensurePrivateDir(this.dir);
    const file = join(this.dir, DEVICES_FILE);
    withFileLock(file, () => {
      const phones = change(this.phones());
      if (phones) writePrivateFile(file, encodePairedPhones({ v: 1, phones }));
    }, doing);
  }
}

/** The phones `phone` would not replace: those with another id, Noise key and relay key. */
function otherPhones(phones: PairedPhone[], phone: Pick<PairedPhone, 'id' | 'noise' | 'relay'>): PairedPhone[] {
  return phones.filter((p) => p.id !== phone.id && p.noise !== phone.noise && p.relay !== phone.relay);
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
    // without hard links, where only a file not there yet may be replaced:
    // looked for and renamed into place holding `<file>.lock`, or two daemons
    // could both find none and the second rename replace the first's keys.
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
      withFileLock(file, () => {
        if (readIfThere(file) === undefined) renameSync(temp, file);
      }, 'make the computer identity');
    }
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

/** Removes `file` if it is there, waiting out a moment's refusal on Windows. */
function removeIfThere(file: string): void {
  try {
    retryRefused(() => unlinkSync(file));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}
