import { Agent, request } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { telemetryEndpoint, type TelemetrySettings, type TelemetrySignal, type TelemetrySecrets, type TelemetryResult, type TelemetryStatus } from './contract';
import { point, type Point } from './point';

function destination(config: TelemetrySettings, secrets: TelemetrySecrets, signal: TelemetrySignal) {
  const { owner, port, path } = telemetryEndpoint(config, signal);
  const { auth, headerName, extraHeaders } = config[owner];
  const values = secrets[owner];
  const headers: Record<string, string> = Object.create(null);
  if (auth === 'basic') {
    if (!values?.user || !values.password) return;
    headers.Authorization = 'Basic ' + Buffer.from(values.user + ':' + values.password).toString('base64');
  } else if (auth === 'bearer') {
    if (!values?.token) return;
    headers.Authorization = 'Bearer ' + values.token;
  }
  for (const name of auth === 'header' ? [headerName, ...extraHeaders] : extraHeaders) {
    const value = values?.headers?.[name];
    if (!value || !Object.hasOwn(values?.headers ?? {}, name)) return;
    headers[name] = value;
  }
  return { port, path, headers };
}

type Target = NonNullable<ReturnType<typeof destination>>;
type Codec = ReturnType<typeof import('./sdk').encoder>;
interface Delivery { result: TelemetryResult; rejected?: number; retryAfter?: string }

// The standard exporters accept process configuration and don't expose HTTP
// status to the host. A private agent bypasses even Node's global env proxy.
function post(target: Target, body: Uint8Array, stop: AbortSignal, codec: Codec): Promise<Delivery> {
  const signal = AbortSignal.any([stop, AbortSignal.timeout(1200)]);
  return new Promise(resolve => {
    const failed = () => resolve({ result: { error: stop.aborted ? 'cancelled' : signal.aborted ? 'timeout' : 'network' } });
    const req = request({
      hostname: '127.0.0.1', port: target.port, path: target.path, method: 'POST', signal,
      agent: new Agent({ keepAlive: false, proxyEnv: {} }),
      headers: { ...target.headers, 'Content-Type': 'application/x-protobuf', 'Content-Length': body.length },
    }, res => {
      const status = res.statusCode ?? 0;
      res.on('error', failed);
      if (status !== 200) {
        resolve({ result: { status }, retryAfter: res.headers['retry-after'] });
        res.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 16384) {
          resolve({ result: { status, error: 'response' } });
          res.destroy();
        } else chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          const rejected = size ? codec.partial(Buffer.concat(chunks)) : undefined;
          resolve({ result: rejected === undefined ? { status } : { status, error: 'partial' }, rejected });
        } catch { resolve({ result: { status, error: 'response' } }); }
      });
    });
    req.on('error', failed);
    req.end(body);
  });
}

export class Channel {
  private readonly target;
  private readonly stop = new AbortController();
  private codec?: Codec;
  private timer?: NodeJS.Timeout;
  private sending?: Promise<void>;
  private queue: { point: Point; size: number }[] = [];
  private bytes = 0;
  constructor(private signal: TelemetrySignal, config: TelemetrySettings, secrets: TelemetrySecrets, private health: TelemetryStatus[TelemetrySignal]) {
    this.target = destination(config, secrets, signal);
  }

  private report(result: TelemetryResult) {
    if (result.status === 200 && !result.error) this.health.lastSuccess = Date.now();
    else this.health.lastError = { ...result, at: Date.now() };
    return result;
  }

  // SDK batch processors neither cap bytes (including during lazy load) nor
  // discard queued content on revocation. Each signal owns one bounded drain.
  push(p: Point) {
    if (this.signal === 'traces' && p.logOnly) return;
    let size = 512;
    for (const [key, value] of Object.entries(p.attributes)) {
      size += key.length + 32 + (typeof value === 'string' ? Buffer.byteLength(value) : 8);
    }
    if (this.queue.length >= 1024 || this.bytes + size > 2 * 1024 * 1024 || size > 96 * 1024) {
      this.health.dropped++;
      this.report({ error: 'overflow' });
      return;
    }
    this.queue.push({ point: p, size });
    this.bytes += size;
    if (!this.timer && !this.sending) this.timer = setTimeout(() => void this.flush(), 100).unref();
  }

  private flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    return this.sending ??= this.drain().finally(() => {
      this.sending = undefined;
      if (this.queue.length && !this.stop.signal.aborted) void this.flush();
    });
  }

  private async drain() {
    while (this.queue.length && !this.stop.signal.aborted) {
      const batch = this.queue.splice(0, this.signal === 'metrics' ? 1024 : 64);
      for (const item of batch) this.bytes -= item.size;
      try {
        this.codec ??= (await import('./sdk')).encoder(this.signal);
        const { result, rejected } = await this.deliver(this.codec, batch.map(item => item.point));
        this.report(result);
        if (result.error || result.status !== 200) this.health.dropped += rejected ?? batch.length;
      } catch {
        this.health.dropped += batch.length;
        this.report({ error: this.stop.signal.aborted ? 'cancelled' : 'encoding' });
      }
    }
  }

  private async deliver(codec: Codec, points: Point[]): Promise<Delivery> {
    if (!this.target) return { result: { error: 'credentials' } };
    const body = await codec.encode(points);
    if (!body) return { result: { error: 'encoding' } };
    const signal = this.stop.signal;
    const first = await post(this.target, body, signal, codec);
    const { result, retryAfter } = first;
    if (result.error !== 'network' && ![429, 502, 503, 504].includes(result.status ?? 0)) return first;
    const ms = !retryAfter ? 150 : /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
    if (ms > 1500) return first;
    await wait(Number.isNaN(ms) ? 150 : Math.max(0, ms), undefined, { signal });
    return post(this.target, body, signal, codec);
  }

  async probe(): Promise<TelemetryResult> {
    try {
      const codec = (await import('./sdk')).encoder(this.signal);
      try {
        return this.report((await this.deliver(codec, [point('ordewell.test', {})])).result);
      } finally { await codec.close(); }
    } catch { return this.report({ error: 'encoding' }); }
  }

  cancel() {
    clearTimeout(this.timer);
    this.health.dropped += this.queue.length;
    this.queue = [];
    this.stop.abort();
    void this.codec?.close()?.catch(() => {});
  }

  async shutdown() {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([this.flush(), new Promise<void>(resolve => { timer = setTimeout(resolve, 1800); })]);
    } finally {
      clearTimeout(timer);
      this.cancel();
    }
  }
}
