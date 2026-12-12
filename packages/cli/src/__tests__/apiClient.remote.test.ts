import { afterEach, describe, expect, it } from 'vitest';
import http from 'http';
import { WebSocketServer } from 'ws';
import { DAEMON_SUBPROTOCOL, DAEMON_TOKEN_SUBPROTOCOL_PREFIX } from '@ordewell/core';
import { ApiClient } from '../apiClient';

/**
 * A daemon on another machine, reached through a forward (ADR-0084 M3): the
 * local end of the forward is not the daemon's port, so `Host` names the
 * daemon's own, and no file here holds its token.
 */
describe('the CLI driving a forwarded daemon', () => {
  let server: http.Server | undefined;
  let sockets: WebSocketServer | undefined;

  afterEach(() => {
    sockets?.close();
    server?.closeAllConnections();
    server?.close();
  });

  it('names the remote port in Host and presents the token it was given, on requests and on the socket', async () => {
    const seen: Array<{ host?: string; auth?: string; protocols?: string; origin?: string }> = [];
    server = http.createServer((req, res) => {
      seen.push({ host: req.headers.host, auth: req.headers.authorization, origin: req.headers.origin });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ runners: [], orchestratorModel: 'm' }));
    });
    sockets = new WebSocketServer({
      server,
      handleProtocols: () => DAEMON_SUBPROTOCOL,
      verifyClient: ({ req }: { req: http.IncomingMessage }) => {
        seen.push({ host: req.headers.host, protocols: req.headers['sec-websocket-protocol'] as string, origin: req.headers.origin });
        return true;
      },
    });
    const port = await new Promise<number>((resolve) => server!.listen(0, '127.0.0.1', () => {
      const address = server!.address();
      resolve(typeof address === 'object' && address ? address.port : 0);
    }));
    let token = 'first';
    const api = new ApiClient(port, '/srv/app', 'tui', { hostPort: 3742, token: () => token });

    await api.getRunners();
    token = 'second';
    await api.getRunners();
    const followed = api.followSession('s1', () => {});
    expect(await followed.ready).toBe(true);
    followed.close();

    expect(seen[0]).toEqual({ host: '127.0.0.1:3742', auth: 'Bearer first', origin: undefined });
    expect(seen[1].auth).toBe('Bearer second');
    expect(seen[2].host).toBe('127.0.0.1:3742');
    expect(seen[2].protocols).toContain(`${DAEMON_TOKEN_SUBPROTOCOL_PREFIX}second`);
    expect(seen[2].origin).toBeUndefined();
  });

  it('lists the skills of the folder there', async () => {
    let url = '';
    server = http.createServer((req, res) => {
      url = req.url ?? '';
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ skills: [{ name: 'grilling', description: 'Ask', appliesTo: 'planner' }] }));
    });
    const port = await new Promise<number>((resolve) => server!.listen(0, '127.0.0.1', () => {
      const address = server!.address();
      resolve(typeof address === 'object' && address ? address.port : 0);
    }));

    const { skills } = await new ApiClient(port, '/srv/app', 'tui', { hostPort: 3742, token: () => 't' }).listSkills();

    expect(skills.map((s) => s.name)).toEqual(['grilling']);
    expect(url).toBe('/api/skills?workspace=%2Fsrv%2Fapp');
  });
});
