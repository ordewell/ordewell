import http from 'node:http';
import { afterEach, beforeEach, expect, it } from 'vitest';
import WebSocket from 'ws';
import { bearerHeaderValue, tokenSubprotocols } from '@ordewell/core';
import { phoneConnection } from '../phoneConnection';
import { AT, startDaemon } from './linkHarness';
import { until } from './testPhone';

// Without the link's own rules in front: what a phone's connection meets in the daemon itself.
let daemon: Awaited<ReturnType<typeof startDaemon>>;
beforeEach(async () => {
  daemon = await startDaemon();
  daemon.listen();
});
afterEach(() => daemon.close());

function ask(method: string, path: string, { body, token = daemon.token }: { body?: string; token?: string } = {}): Promise<{ status?: number; text: string }> {
  return new Promise((resolve, reject) => {
    const request = http.request({
      method, path, createConnection: () => phoneConnection(daemon.server),
      headers: {
        Host: `127.0.0.1:${daemon.port}`, Authorization: bearerHeaderValue(token),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) }),
      },
    }, (response) => {
      let text = '';
      response.on('data', (chunk: Buffer) => { text += chunk.toString(); });
      response.on('end', () => resolve({ status: response.statusCode, text }));
    });
    request.on('error', reject);
    request.end(body);
  });
}

it('serves a phone by its rules with no help from the link', async () => {
  expect((await ask('GET', '/api/server')).status).toBe(200);
  expect(await ask('POST', '/api/server/shutdown')).toMatchObject({ status: 403, text: expect.stringMatching(/not from a phone/) });
  expect(await ask('POST', '/api/phones/pair')).toMatchObject({ status: 403 });
  expect(await ask('PATCH', '/api/settings', { body: '{"env":{"OPENAI_API_KEY":"sk-x"}}' })).toMatchObject({ status: 403 });
  expect(await ask('GET', '/api/files/tree?workspace=%2Fetc&repo=.')).toMatchObject({ status: 403 });
  expect(await ask('POST', '/api/git/push', { body: '{"workspace":"/etc"}' })).toMatchObject({ status: 403 });
  expect(daemon.local).toEqual([]);
});

it('is admitted by the token like any client', async () => {
  expect((await ask('GET', '/api/server', { token: 'another' })).status).toBe(401);
});

it('carries a body larger than either end buffers, and the answer to one the daemon would not read', async () => {
  const granted = JSON.stringify({ granted: true, pad: 'x'.repeat(2 * 1024 * 1024) });
  expect((await ask('POST', `/api/approvals/s1/ap-1?${AT}`, { body: granted })).status).toBe(200);
  expect(daemon.session.resolveApproval).toHaveBeenCalledWith('ap-1', true);
  const over = await ask('POST', `/api/approvals/s1/ap-1?${AT}`, { body: 'x'.repeat(11 * 1024 * 1024) });
  expect(over).toMatchObject({ status: 413, text: expect.stringMatching(/at most/) });
});

it('opens a session stream and no other socket, and leaves the session when it closes', async () => {
  const open = (path: string) => new WebSocket(`ws://127.0.0.1:${daemon.port}${path}`, tokenSubprotocols(daemon.token), {
    createConnection: () => phoneConnection(daemon.server),
  });
  const refused = open('/ws/other');
  const status = await new Promise((resolve) => refused.once('unexpected-response', (request, response) => { request.destroy(); resolve(response.statusCode); }));
  refused.on('error', () => undefined);
  expect(status).toBe(403);

  const followed = open(`/ws/session/s1?${AT}`);
  await until(() => daemon.sockets.get('s1')?.length === 1, 'the stream');
  followed.terminate();
  await until(() => daemon.sockets.get('s1')?.length === 0, 'the session to be left');
});
