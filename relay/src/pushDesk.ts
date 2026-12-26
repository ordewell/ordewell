/**
 * Who may push to which phone (ADR-0088, "Push"): one object for the relay, with
 * a row for each credential a phone was given for one of its computers.
 *
 * It never holds a credential, only its SHA-256, and no client address: what an
 * address did is counted by its `AddressMeter`. The first computer whose send
 * gets as far as Apple owns the credential.
 *
 * This object runs other requests whenever it waits. So a row is read, checked
 * and written with no `await` between, after the last one, and before Apple is
 * asked. What is looked at sooner only spares the waits. After Apple's answer a
 * row is deleted, or marked by an UPDATE that finds it only while it is there:
 * written whole then, one that its phone took back meanwhile would return.
 */
import { DurableObject } from 'cloudflare:workers';
import { bucket, secondsUntilOne, take } from './allowance';
import { appleKey, signAppleToken } from './apple';
import { LIMITS, toBase64url, type PushEnvironment } from './codec';
import type { Refused } from './counts';
import { budgets, dayOf, midnightAfter, untilTomorrow } from './day';
import {
  APPLE_TOKEN_MS, APPLE_TOKEN_SOONEST_MS, CREDENTIAL_SENDS, CREDENTIAL_SENDS_A_DAY, CREDENTIAL_UNUSED_MS, MAX_CREDENTIALS, REGISTRATIONS_A_DAY,
  SWEEP_PUSHES_AFTER_MS, UNPROVED_SEND_MS,
} from './limits';

const TODAY = 'today';

/** What a request proved, and where it came from. */
export interface Signed {
  key: string;
  ts: number;
  nonce: string;
  /** What the client's address is counted under. */
  from: string;
}

// A type and not an interface, which SqlStorage's rows cannot be.
type Row = {
  token: string;
  environment: PushEnvironment;
  computer: string | null;
  /** What was left of {@link CREDENTIAL_SENDS} at `at`, and how many were sent on the day of it. */
  left: number;
  today: number;
  /** When it was last used, or made. */
  at: number;
  /** The nonces it was used with, each with when it can be forgotten: `[nonce, until][]`, as JSON. */
  nonces: string;
  /** 1 once Apple took a notice for it, so that its device is a real one. */
  proved: number;
  /** While it is not proved: until when the one send it may have with Apple holds it, or 0. */
  asking: number;
};

/** What everyone did today. */
interface Today {
  day: number;
  sends: number;
  registrations: number;
}

interface AppleToken {
  text: string;
  at: number;
  /** A hash of the key it was made with, so that another key makes another at once. */
  key: string;
}

/** Where a notice goes, and what Apple knows the relay by. */
export interface Destination {
  token: string;
  environment: PushEnvironment;
  appleToken: string;
  /** Set while the credential is not proved: what {@link PushDesk.answered} is to be given with Apple's answer. */
  asking?: number;
}

export const pushDeskOf = (env: Env): DurableObjectStub<PushDesk> => env.PUSH_DESK.getByName('pushes');

const appleTokenOf = (environment: PushEnvironment) => `apple ${environment}`;
/** The first moment at which a signature of `ts` is refused as stale. */
const staleAt = (ts: number): number => (ts + LIMITS.authWindowSeconds + 1) * 1000;
const sha256 = async (text: string): Promise<string> =>
  toBase64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));

export class PushDesk extends DurableObject<Env> {
  private readonly making = new Map<PushEnvironment, Promise<string>>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // The indexes make a registration dearer by two rows and save it from reading every one.
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS credentials (
        hash TEXT PRIMARY KEY, token TEXT NOT NULL, environment TEXT NOT NULL, phone TEXT NOT NULL, computer TEXT,
        left REAL NOT NULL, today INTEGER NOT NULL, at INTEGER NOT NULL, nonces TEXT NOT NULL,
        proved INTEGER NOT NULL DEFAULT 0, asking INTEGER NOT NULL DEFAULT 0
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS credentials_phone ON credentials (phone);
      CREATE INDEX IF NOT EXISTS credentials_token ON credentials (token);
      CREATE TABLE IF NOT EXISTS registrations (phone TEXT NOT NULL, nonce TEXT NOT NULL, until INTEGER NOT NULL, PRIMARY KEY (phone, nonce)) WITHOUT ROWID;
    `);
  }

  private get sql(): SqlStorage {
    return this.ctx.storage.sql;
  }

  async register(signed: Signed, token: string, environment: PushEnvironment): Promise<Refused | { credential: string }> {
    const credential = `pc1_${toBase64url(crypto.getRandomValues(new Uint8Array(32)))}`;
    const hash = await sha256(credential);
    const early = this.mayRegister(signed, environment, Date.now());
    if (early) return early;
    const wait = await this.env.ADDRESS_METER.getByName(signed.from).takePush('registrations');
    if (wait > 0) return { refused: 'address-limit', retryAfter: wait };

    const now = Date.now();
    const late = this.mayRegister(signed, environment, now);
    if (late) return late;
    const phone = signed.key;
    // The same device under another key is the same phone after *Start over*.
    this.sql.exec('DELETE FROM credentials WHERE token = ? AND environment = ? AND phone <> ?', token, environment, phone);
    this.sql.exec(
      'DELETE FROM credentials WHERE hash IN (SELECT hash FROM credentials WHERE phone = ? ORDER BY at DESC LIMIT -1 OFFSET ?)', phone, MAX_CREDENTIALS - 1,
    );
    this.sql.exec(
      'INSERT INTO credentials (hash, token, environment, phone, computer, left, today, at, nonces) VALUES (?, ?, ?, ?, NULL, ?, 0, ?, ?)',
      hash, token, environment, phone, CREDENTIAL_SENDS.burst, now, '[]',
    );
    this.sql.exec('DELETE FROM registrations WHERE until <= ?', now);
    this.sql.exec('INSERT INTO registrations (phone, nonce, until) VALUES (?, ?, ?)', phone, signed.nonce, staleAt(signed.ts));
    this.countToday('registrations', now);
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(midnightAfter(now) + SWEEP_PUSHES_AFTER_MS);
    return { credential };
  }

  /** Counts a send, and says where it goes. From here on the credential is this computer's, whatever Apple says. */
  async send(signed: Signed, hash: string): Promise<Refused | Destination> {
    const early = this.maySend(signed, hash, Date.now());
    if ('refused' in early) return early;
    const appleToken = await this.appleToken(early.environment);
    const wait = await this.env.ADDRESS_METER.getByName(signed.from).takePush('sends');
    if (wait > 0) return { refused: 'address-limit', retryAfter: wait };

    const now = Date.now();
    const row = this.maySend(signed, hash, now);
    if ('refused' in row) return row;
    const left = bucket(row.left, row.at);
    take(left, CREDENTIAL_SENDS, 1, now);
    const nonces = [...noncesOf(row).filter(([, until]) => until > now), [signed.nonce, staleAt(signed.ts)]];
    const asking = row.proved ? 0 : now + UNPROVED_SEND_MS;
    this.sql.exec(
      'UPDATE credentials SET computer = ?, left = ?, today = ?, at = ?, nonces = ?, asking = ? WHERE hash = ?',
      signed.key, left.left, sentToday(row, now) + 1, now, JSON.stringify(nonces), asking, hash,
    );
    this.countToday('sends', now);
    return { token: row.token, environment: row.environment, appleToken, ...(asking ? { asking } : {}) };
  }

  /** Apple answered a send of a credential that was not proved, and its device token is not dead. */
  answered(hash: string, asking: number, taken: boolean): void {
    if (taken) this.sql.exec('UPDATE credentials SET proved = 1, asking = 0 WHERE hash = ?', hash);
    // Only its own hold: a later send may have one by now.
    else this.sql.exec('UPDATE credentials SET asking = 0 WHERE hash = ? AND asking = ?', hash, asking);
  }

  /** Says nothing of whether there was one, or whose it is. */
  unregister(phone: string, hash: string): void {
    this.sql.exec('DELETE FROM credentials WHERE hash = ? AND phone = ?', hash, phone);
  }

  /** Apple said that the device token is dead. */
  forget(hash: string): void {
    this.sql.exec('DELETE FROM credentials WHERE hash = ?', hash);
  }

  /** Apple said that this token of the relay's is too old. It takes a new one no sooner than twenty minutes after the last. */
  expired(environment: PushEnvironment, text: string): void {
    const { kv } = this.ctx.storage;
    const kept = kv.get<AppleToken>(appleTokenOf(environment));
    if (kept?.text === text && Date.now() - kept.at > APPLE_TOKEN_SOONEST_MS) kv.delete(appleTokenOf(environment));
  }

  /** Once a day: forgets what nobody used for 90 days, and yesterday's counts and nonces. */
  async alarm(): Promise<void> {
    const now = Date.now();
    const { kv } = this.ctx.storage;
    this.sql.exec('DELETE FROM credentials WHERE at <= ?', now - CREDENTIAL_UNUSED_MS);
    this.sql.exec('DELETE FROM registrations WHERE until <= ?', now);
    // Of one used so long ago that even a nonce signed ahead of the clock then is over.
    this.sql.exec("UPDATE credentials SET nonces = '[]' WHERE nonces <> '[]' AND at <= ?", now - (2 * LIMITS.authWindowSeconds + 1) * 1000);
    if (kv.get<Today>(TODAY)?.day !== dayOf(now)) kv.delete(TODAY);
    for (const environment of ['production', 'sandbox'] as const) {
      const kept = kv.get<AppleToken>(appleTokenOf(environment));
      if (kept && now - kept.at >= APPLE_TOKEN_MS) kv.delete(appleTokenOf(environment));
    }
    const rows = this.sql.exec<{ n: number }>('SELECT (SELECT count(*) FROM credentials) + (SELECT count(*) FROM registrations) AS n').one().n;
    if (rows > 0 || [...kv.list()].length > 0) await this.ctx.storage.setAlarm(midnightAfter(now) + SWEEP_PUSHES_AFTER_MS);
  }

  private mayRegister({ key, ts, nonce }: Signed, environment: PushEnvironment, now: number): Refused | undefined {
    // Looked at again: it may have waited here for longer than its nonce is kept.
    if (now >= staleAt(ts)) return { refused: 'stale' };
    if (this.sql.exec('SELECT 1 FROM registrations WHERE phone = ? AND nonce = ?', key, nonce).toArray().length > 0) return { refused: 'replayed' };
    if (!appleKey(this.env, environment)) return { refused: 'push-off' };
    return this.today(now).registrations >= REGISTRATIONS_A_DAY ? { refused: 'day-full' } : undefined;
  }

  /** The credential's row while `signed` may send with it now. Changes nothing. */
  private maySend({ key, ts, nonce }: Signed, hash: string, now: number): Refused | Row {
    if (now >= staleAt(ts)) return { refused: 'stale' };
    const [row] = this.sql.exec<Row>(
      'SELECT token, environment, computer, left, today, at, nonces, proved, asking FROM credentials WHERE hash = ? AND at > ?', hash, now - CREDENTIAL_UNUSED_MS,
    ).toArray();
    // Another computer's is told as one that is not there: whoever stole it learns nothing.
    if (!row || (row.computer !== null && row.computer !== key)) return { refused: 'no-credential' };
    if (noncesOf(row).some(([seen]) => seen === nonce)) return { refused: 'replayed' };
    if (!appleKey(this.env, row.environment)) return { refused: 'push-off' };
    if (sentToday(row, now) >= CREDENTIAL_SENDS_A_DAY) return { refused: 'push-limit', retryAfter: untilTomorrow(now) };
    const left = bucket(row.left, row.at);
    if (!take(left, CREDENTIAL_SENDS, 1, now)) return { refused: 'push-limit', retryAfter: secondsUntilOne(left, CREDENTIAL_SENDS) };
    if (!row.proved && row.asking > now) return { refused: 'push-limit', retryAfter: Math.ceil((row.asking - now) / 1000) };
    return this.today(now).sends >= budgets(this.env).everyone.notices ? { refused: 'day-full' } : row;
  }

  private today(now: number): Today {
    const kept = this.ctx.storage.kv.get<Today>(TODAY);
    return kept?.day === dayOf(now) ? kept : { day: dayOf(now), sends: 0, registrations: 0 };
  }

  private countToday(what: 'sends' | 'registrations', now: number): void {
    const today = this.today(now);
    this.ctx.storage.kv.put(TODAY, { ...today, [what]: today[what] + 1 });
  }

  /** The one token every send shares: Apple refuses a relay that shows it a new one too often. */
  private appleToken(environment: PushEnvironment): Promise<string> {
    const making = this.making.get(environment) ?? this.makeAppleToken(environment).finally(() => this.making.delete(environment));
    this.making.set(environment, making);
    return making;
  }

  private async makeAppleToken(environment: PushEnvironment): Promise<string> {
    const key = appleKey(this.env, environment);
    if (!key) throw new Error('no Apple key');
    const made = await sha256(JSON.stringify(key));
    const kept = this.ctx.storage.kv.get<AppleToken>(appleTokenOf(environment));
    const now = Date.now();
    if (kept?.key === made && now - kept.at < APPLE_TOKEN_MS) return kept.text;
    const text = await signAppleToken(key, now);
    this.ctx.storage.kv.put(appleTokenOf(environment), { text, at: now, key: made } satisfies AppleToken);
    return text;
  }
}

const noncesOf = (row: Row): [string, number][] => JSON.parse(row.nonces) as [string, number][];
const sentToday = ({ at, today }: Row, now: number): number => (dayOf(at) === dayOf(now) ? today : 0);
