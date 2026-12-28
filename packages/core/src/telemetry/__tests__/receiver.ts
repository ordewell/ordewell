import { once } from 'node:events';
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import { afterEach, beforeEach } from 'vitest';
import { shutdown } from '..';
import { defaultTelemetrySettings, TELEMETRY_CONTENT, TELEMETRY_SIGNALS, type TelemetryContent, type TelemetrySettings, type TelemetrySignal } from '../contract';
import { decode } from './decode';

/** A receiver on a free local port, up for each test of the file that calls this. */
export function receiver() {
  const kit = {
    port: 0,
    requests: [] as { path: string; headers: IncomingHttpHeaders; body: Buffer; at: number }[],
    respond: (res: ServerResponse, _path: string): void => { res.end(); },
    /** Every signal in `signals` on, at the shared endpoint, with `content` allowed. */
    settings(signals: readonly TelemetrySignal[] = TELEMETRY_SIGNALS, content: readonly TelemetryContent[] = []): TelemetrySettings {
      const config = defaultTelemetrySettings();
      config.enabled = true;
      config.shared.port = kit.port;
      for (const signal of signals) config[signal].enabled = true;
      for (const key of TELEMETRY_CONTENT) config.content[key] = content.includes(key);
      return config;
    },
    paths: () => kit.requests.map(r => r.path).sort(),
    sent: () => kit.requests.map(r => r.body.toString()).join('\n'),
    rows: (key: TelemetrySignal) => kit.requests.filter(r => r.path.endsWith('/' + key)).flatMap(r =>
      decode(key === 'logs' ? 'Log' : key === 'traces' ? 'Span' : 'Metric', r.body)),
  };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      kit.requests.push({ path: req.url!, headers: req.headers, body: Buffer.concat(chunks), at: performance.now() });
      kit.respond(res, req.url!);
    });
  });
  beforeEach(async () => {
    kit.requests.length = 0;
    kit.respond = res => { res.end(); };
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No capture port');
    kit.port = address.port;
  });
  afterEach(async () => {
    await shutdown();
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
  });
  return kit;
}
