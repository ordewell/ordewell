import { Agent, request } from 'node:http';
import type { OtlpEndpoint } from './otlp';

let pending: Promise<unknown> = Promise.resolve();
let queued = 0;
let bytes = 0;
let offline = false;

export function send({ port, path }: OtlpEndpoint, body: Buffer): Promise<boolean> {
  if (queued >= 128 || bytes + body.length > 4 * 1024 * 1024) return Promise.resolve(false);
  bytes += body.length;
  queued++;
  const sent = pending.then(() => new Promise<void>((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port, path: path.replace(/[^\x21-\x7e]+/gu, encodeURIComponent), method: 'POST', signal: AbortSignal.timeout(1500),
      agent: new Agent({ keepAlive: false, proxyEnv: {} }),
      headers: { 'Content-Type': 'application/x-protobuf', 'Content-Length': body.length },
    }, res => {
      res.destroy();
      const status = res.statusCode ?? 0;
      if (status >= 200 && status < 300) resolve();
      else reject();
    });
    req.on('socket', socket => socket.unref());
    req.on('error', reject);
    req.end(body);
  })).then(() => {
    offline = false;
    return true;
  }, () => {
    if (!offline) console.warn('OTLP receiver unavailable. Dropping traces.');
    offline = true;
    return false;
  }).finally(() => { queued--; bytes -= body.length; });
  pending = sent;
  return sent;
}
