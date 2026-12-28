import { Agent, request } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import {
  telemetryEndpoint, type TelemetryContent, type TelemetryResult, type TelemetrySecrets, type TelemetrySettings, type TelemetrySignal, type TelemetrySignalStatus,
} from './contract';
import { point, revoke, type Point } from './point';

const REQUEST_MS = 5_000;
/** How long an exit waits for what is left, dead receivers included. */
export const SHUTDOWN_MS = 1_800;
/** Long enough to gather a burst, short enough to read as live. */
const BATCH_MS = 500;
const METRICS_MS = 10_000;
const MAX_POINTS = 2048;
const MAX_BYTES = 8 * 1024 * 1024;
const BATCH_POINTS = 128;
const BATCH_BYTES = 1024 * 1024;
const MAX_ANSWER = 16 * 1024;
const RETRY_MS = [250, 1_000];
/** The most a receiver's Retry-After can hold a signal back. */
const MAX_PAUSE_MS = 60_000;

interface Target { port: number; path: string; headers: Record<string, string> }

/** Where a signal goes and what it presents there; undefined when a value it needs is not saved. */
function targetOf(signal: TelemetrySignal, config: TelemetrySettings, secrets: TelemetrySecrets): Target | undefined {
  const { owner, port, path } = telemetryEndpoint(config, signal);
  const { auth, headerName, extraHeaders } = config[owner];
  // This owner's alone: an endpoint of its own never presents what is saved for the shared one.
  const { token, user, password, headers: saved = {} } = secrets[owner] ?? {};
  const headers: Record<string, string> = {};
  if (auth === 'basic') {
    if (!user || !password) return undefined;
    headers.Authorization = 'Basic ' + Buffer.from(user + ':' + password).toString('base64');
  } else if (auth === 'bearer') {
    if (!token) return undefined;
    headers.Authorization = 'Bearer ' + token;
  }
  for (const name of auth === 'header' ? [headerName, ...extraHeaders] : extraHeaders) {
    if (!Object.hasOwn(saved, name)) return undefined;
    headers[name] = saved[name];
  }
  return { port, path, headers };
}

type Sdk = typeof import('./sdk');
interface Delivery { result: TelemetryResult; rejected?: number; retryAfter?: string }

// The official HTTP exporters merge OTEL_* endpoints and headers from the
// environment, and give the caller no status to show. This one connection has
// no DNS, no redirect (`http.request` follows none), and an agent of its own
// that no proxy variable or global agent reaches.
function post(signal: TelemetrySignal, target: Target, body: Uint8Array, stop: AbortSignal, sdk: Sdk): Promise<Delivery> {
  const limit = AbortSignal.any([stop, AbortSignal.timeout(REQUEST_MS)]);
  return new Promise(resolve => {
    const failed = () => resolve({ result: { error: stop.aborted ? 'cancelled' : limit.aborted ? 'timeout' : 'network' } });
    const req = request({
      hostname: '127.0.0.1', port: target.port, path: target.path, method: 'POST', signal: limit,
      agent: new Agent({ keepAlive: false, proxyEnv: {} }),
      headers: { ...target.headers, 'Content-Type': 'application/x-protobuf', 'Content-Length': body.length },
    }, res => {
      const status = res.statusCode ?? 0;
      const answer = (delivery: Delivery) => {
        resolve(delivery);
        res.destroy();
      };
      res.on('error', failed);
      if (status < 200 || status > 299) return answer({ result: { status }, retryAfter: res.headers['retry-after'] });
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_ANSWER) answer({ result: { status, error: 'response' } });
        else chunks.push(chunk);
      });
      res.on('end', () => {
        // Several receivers take everything and answer with no body, or 204.
        if (!size) return answer({ result: { status } });
        try {
          const rejected = sdk.rejected(signal, Buffer.concat(chunks), res.headers['content-type']);
          answer({ result: rejected === undefined ? { status } : { status, error: 'partial' }, rejected });
        } catch { answer({ result: { status, error: 'response' } }); }
      });
    });
    req.on('error', failed);
    req.on('close', failed);
    req.end(body);
  });
}

const ok = ({ status, error }: TelemetryResult) => status !== undefined && status >= 200 && status < 300 && !error;
/** A timeout is not here: the receiver may have taken the batch, and would keep it twice. */
const passing = ({ status, error }: TelemetryResult) => error === 'network' || (status !== undefined && [429, 502, 503, 504].includes(status));

/** What a receiver says it refused of `sent`, as far as that can be true: it may answer anything. */
const refused = (told: number, sent: number) => Number.isSafeInteger(told) && told > 0 ? Math.min(told, sent) : 0;

function pauseAsked(retryAfter: string | undefined): number {
  if (!retryAfter) return 0;
  const ms = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
  return ms > 0 ? Math.min(ms, MAX_PAUSE_MS) : 0;
}

/** One signal's way out. Each has its own queue, connection, pauses and status, so none waits for another. */
export interface Channel {
  push(p: Point): void;
  /** One made-up record, sent once and at once, pause or not: a person asked, and waits. */
  probe(): Promise<TelemetryResult>;
  revoke(off: ReadonlySet<TelemetryContent>): void;
  /** Off at once: the request on its way is cut, and nothing waiting is sent. */
  cancel(): void;
  shutdown(): Promise<void>;
}

abstract class Outlet implements Channel {
  protected readonly stop = new AbortController();
  /** The receiver asked for nothing before this moment. */
  protected resumeAt = 0;

  constructor(protected readonly signal: TelemetrySignal, private readonly target: Target | undefined, protected readonly health: TelemetrySignalStatus) {}

  abstract push(p: Point): void;
  protected abstract sample(sdk: Sdk): Promise<Uint8Array | undefined>;
  abstract revoke(off: ReadonlySet<TelemetryContent>): void;
  protected abstract flush(): Promise<void>;
  protected abstract discard(): void;

  protected report(result: TelemetryResult) {
    if (ok(result)) this.health.lastSuccess = Date.now();
    else this.health.lastError = { ...result, at: Date.now() };
    return result;
  }

  protected async deliver(sdk: Sdk, body: Uint8Array | undefined, stop = this.stop.signal): Promise<Delivery> {
    const delivery: Delivery = !this.target ? { result: { error: 'credentials' } }
      : !body ? { result: { error: 'encoding' } } : await post(this.signal, this.target, body, stop, sdk);
    this.resumeAt = Math.max(this.resumeAt, Date.now() + pauseAsked(delivery.retryAfter));
    this.report(delivery.result);
    return delivery;
  }

  async probe(): Promise<TelemetryResult> {
    try {
      const sdk = await import('./sdk');
      return (await this.deliver(sdk, await this.sample(sdk))).result;
    } catch { return this.report({ error: 'encoding' }); }
  }

  cancel() {
    this.stop.abort();
    this.discard();
  }

  async shutdown() {
    const late = new AbortController();
    await Promise.race([this.flush(), wait(SHUTDOWN_MS, undefined, { signal: late.signal })]).catch(() => {});
    late.abort();
    this.cancel();
  }
}

const TEXT_FACTOR = 3;

/**
 * Spans or log records waiting to be sent. The SDK's batch processors bound a
 * queue by count alone, whatever the text in it, cannot give up what a switch
 * just turned off, and do not say what they dropped or honour Retry-After.
 */
class Queue extends Outlet {
  protected declare readonly signal: 'traces' | 'logs';
  private queue: { point: Point; size: number }[] = [];
  private bytes = 0;
  private timer?: NodeJS.Timeout;
  private sending?: Promise<void>;
  private flying: Point[] = [];
  private flight?: AbortController;

  push(p: Point) {
    if (this.signal === 'traces' && p.logOnly) return;
    let size = 1024;
    for (const text of Object.values(p.content ?? {})) size += text.length * TEXT_FACTOR;
    if (this.queue.length >= MAX_POINTS || this.bytes + size > MAX_BYTES) {
      this.health.dropped++;
      this.report({ error: 'overflow' });
      return;
    }
    // Its own content object: each queue gives up its text by itself.
    this.queue.push({ point: p.content ? { ...p, content: { ...p.content } } : p, size });
    this.bytes += size;
    if (!this.timer && !this.sending) this.timer = setTimeout(() => void this.flush(), BATCH_MS).unref();
  }

  protected flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    return this.sending ??= this.drain().finally(() => { this.sending = undefined; });
  }

  private pause(ms: number) {
    return wait(Math.max(ms, this.resumeAt - Date.now()), undefined, { signal: this.stop.signal, ref: false });
  }

  private batch(): Point[] {
    let count = 0;
    let bytes = 0;
    while (count < this.queue.length && count < BATCH_POINTS && (count === 0 || bytes + this.queue[count].size <= BATCH_BYTES)) bytes += this.queue[count++].size;
    this.bytes -= bytes;
    return this.queue.splice(0, count).map(item => item.point);
  }

  private async drain() {
    while (this.queue.length && !this.stop.signal.aborted) {
      try {
        const sdk = await import('./sdk');
        if (this.resumeAt > Date.now()) await this.pause(0);
        if (this.stop.signal.aborted) return;
        this.flying = this.batch();
        await this.sendBatch(sdk);
      } catch {
        // Cut short by `cancel`, which counts what was on its way.
        if (this.stop.signal.aborted) return;
        this.health.dropped += this.flying.length;
        this.report({ error: 'encoding' });
      }
      this.flying = [];
    }
  }

  private async sendBatch(sdk: Sdk) {
    for (let tries = 0; ;) {
      this.flight = new AbortController();
      const { result, rejected } = await this.deliver(sdk, sdk.encode(this.signal, this.flying), AbortSignal.any([this.stop.signal, this.flight.signal]));
      if (this.stop.signal.aborted || ok(result)) return;
      // Its text was taken back while it was on its way: it goes again without.
      if (this.flight.signal.aborted) continue;
      if (!passing(result) || tries === RETRY_MS.length) {
        this.health.dropped += rejected === undefined ? this.flying.length : refused(rejected, this.flying.length);
        return;
      }
      await this.pause(RETRY_MS[tries++]);
    }
  }

  protected async sample(sdk: Sdk) {
    return sdk.encode(this.signal, [point('ordewell.test', {})]);
  }

  revoke(off: ReadonlySet<TelemetryContent>) {
    for (const item of this.queue) revoke(item.point, off);
    if (this.flying.map(p => revoke(p, off)).some(Boolean)) this.flight?.abort();
  }

  protected discard() {
    clearTimeout(this.timer);
    this.health.dropped += this.queue.length + this.flying.length;
    this.queue = [];
    this.flying = [];
    this.bytes = 0;
  }
}

/** Metrics need no queue: the SDK adds them up, and a total that failed to arrive is in the next one. */
class Metrics extends Outlet {
  private early: Point[] = [];
  private totals?: ReturnType<Sdk['meters']>;
  private starting?: Promise<void>;

  push({ content: _, ...p }: Point) {
    if (this.totals) return this.totals.record(p);
    if (this.early.length < MAX_POINTS) this.early.push(p);
    else this.health.dropped++;
    void this.start();
  }

  private start() {
    return this.starting ??= import('./sdk').then(sdk => {
      if (this.stop.signal.aborted) return;
      this.totals = sdk.meters(async (body, sent) => {
        if (this.stop.signal.aborted || this.resumeAt > Date.now()) return false;
        const { result, rejected } = await this.deliver(sdk, body);
        this.health.dropped += refused(rejected ?? 0, sent);
        return ok(result);
      }, METRICS_MS);
      for (const p of this.early) this.totals.record(p);
      this.early = [];
    }).catch(() => { this.report({ error: 'encoding' }); });
  }

  protected async sample(sdk: Sdk) {
    let sample: Uint8Array | undefined;
    const once = sdk.meters(async body => { sample = body; return true; }, METRICS_MS);
    once.record(point('ordewell.test', {}));
    await once.shutdown();
    return sample;
  }

  revoke() {}

  protected async flush() {
    if (!this.starting) return;
    await this.starting;
    await this.totals?.flush();
  }

  protected discard() {
    this.early = [];
    // Its last export is refused by `stop`, so this only ends the timer.
    void this.totals?.shutdown().catch(() => {});
  }
}

/**
 * The channel for a signal, and the identity of where it leads: while that
 * stays the same, new settings leave its queue and status alone.
 */
export function openChannel(signal: TelemetrySignal, config: TelemetrySettings, secrets: TelemetrySecrets) {
  const target = targetOf(signal, config, secrets);
  return {
    identity: JSON.stringify(target ?? telemetryEndpoint(config, signal)),
    open: (health: TelemetrySignalStatus): Channel => signal === 'metrics' ? new Metrics(signal, target, health) : new Queue(signal, target, health),
  };
}
