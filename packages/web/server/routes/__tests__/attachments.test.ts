import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { Hono } from 'hono';
import { bearerHeaderValue, createEmptyPlan, saveSession, SessionNotFoundError, type Attachment, type ErrorBody } from '@ordewell/core';
import { attachmentsRoute } from '../attachments';
import { createRequestListener } from '../../nodeAdapter';
import { SessionOpenElsewhereError, type OrchestratorPool } from '../../pool/orchestratorPool';

/** Core's attachment fixtures (models/__tests__/fixtures/attachments), as real encoders wrote them. */
const FIXTURES: Record<string, string> = {
  '3x2.png': 'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVR42mNwaDgAQQxwFgBXFAkBu3uNvAAAAABJRU5ErkJggg==',
  '2001x1.png': 'iVBORw0KGgoAAAANSUhEUgAAB9EAAAABCAIAAADmXckUAAAAIklEQVR42u3CQREAAAgDIKMtmtGMZoh94Zjsqaqqqqqq/QeEg7om3fhJewAAAABJRU5ErkJggg==',
  // Only a PDF's header is read.
  'one-page.pdf': Buffer.from('%PDF-1.3\n%%EOF\n').toString('base64'),
};
const fixture = (name: string) => Buffer.from(FIXTURES[name], 'base64');

// `shasum -a 256` of 3x2.png.
const PNG_SHA = '5a7fd6ab732affe5caaf96a2e48fda5b9cf1099d505a32e6fed098e73128801c';

/** A pool holding no session, or `held`'s id for another workspace. */
function pool(held?: { id: string; workspace: string }): OrchestratorPool {
  return {
    live: (id: string, workspace: string | undefined) => {
      if (held && id === held.id && workspace !== undefined && workspace !== held.workspace) throw new SessionOpenElsewhereError(id, held.workspace);
      return undefined;
    },
    session: () => { throw new SessionNotFoundError(); },
  } as unknown as OrchestratorPool;
}

describe('POST /api/sessions/:id/attachments', () => {
  let workspace: string;
  let app: Hono;

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-attach-route-'));
    app = new Hono().route('/api/sessions', attachmentsRoute(pool()));
  });

  afterEach(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  const upload = (body: unknown, id = 'session-1', ws: string | undefined = workspace) =>
    app.request(`/api/sessions/${id}/attachments${ws === undefined ? '' : `?workspace=${encodeURIComponent(ws)}`}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });

  const attachmentsDir = (id = 'session-1') => path.join(workspace, '.ordewell', 'sessions', id, 'attachments');

  it('keeps the file in the session and answers the attachment', async () => {
    const res = await upload({ name: 'shot.png', mime: 'image/png', data: fixture('3x2.png').toString('base64') });
    expect(res.status).toBe(200);
    const attachment = await res.json() as Attachment;
    expect(attachment).toEqual({ id: expect.any(String), sha256: PNG_SHA, name: 'shot.png', mime: 'image/png', bytes: 73, width: 3, height: 2, kind: 'image' });
    const file = path.join(attachmentsDir(), `${PNG_SHA}.png`);
    expect(fs.readFileSync(file)).toEqual(fixture('3x2.png'));
    expect(fs.statSync(file).mode & 0o222).toBe(0);
  });

  it('keeps the same bytes sent twice as one file', async () => {
    const data = fixture('3x2.png').toString('base64');
    const first = await (await upload({ name: 'a.png', mime: 'image/png', data })).json() as Attachment;
    const second = await (await upload({ name: 'b.png', mime: 'image/png', data })).json() as Attachment;
    expect(second.id).not.toBe(first.id);
    expect(fs.readdirSync(attachmentsDir())).toEqual([`${PNG_SHA}.png`]);
  });

  it.each([
    ['a type it does not take', { name: 'a.gif', mime: 'image/gif', data: fixture('3x2.png').toString('base64') }, 415, 'attachment_type'],
    ['bytes that are not their type', { name: 'a.jpg', mime: 'image/jpeg', data: fixture('3x2.png').toString('base64') }, 400, 'attachment_mismatch'],
    ['an image over 2000 px', { name: 'a.png', mime: 'image/png', data: fixture('2001x1.png').toString('base64') }, 400, 'attachment_dimensions'],
    ['an image not shrunk to 5 MiB', { name: 'a.png', mime: 'image/png', data: padded(fixture('3x2.png'), 5_242_881).toString('base64') }, 413, 'attachment_too_large'],
    ['data that is not base64', { name: 'a.png', mime: 'image/png', data: 'not base64!' }, 400, 'attachment_unreadable'],
    ['no data', { name: 'a.png', mime: 'image/png', data: '' }, 400, 'attachment_unreadable'],
  ])('refuses %s, writing nothing', async (_, body, status, code) => {
    const res = await upload(body);
    expect(res.status).toBe(status);
    expect((await res.json() as ErrorBody).code).toBe(code);
    expect(fs.existsSync(attachmentsDir())).toBe(false);
  });

  it.each([
    ['no name', { mime: 'image/png', data: 'AA==' }],
    ['no type', { name: 'a.png', data: 'AA==' }],
    ['data that is not a string', { name: 'a.png', mime: 'image/png', data: 7 }],
  ])('refuses a body with %s', async (_, body) => {
    const res = await upload(body);
    expect(res.status).toBe(400);
    expect((await res.json() as ErrorBody).code).toBe('refused');
  });

  it('refuses a workspace that does not exist, making no folder there', async () => {
    const gone = path.join(workspace, 'gone');
    const res = await upload({ name: 'a.png', mime: 'image/png', data: fixture('3x2.png').toString('base64') }, 'session-1', gone);
    expect(res.status).toBe(400);
    expect((await res.json() as ErrorBody).code).toBe('workspace_not_found');
    expect(fs.existsSync(gone)).toBe(false);
  });

  it("refuses an id open for another workspace, keeping nothing in this one's", async () => {
    app = new Hono().route('/api/sessions', attachmentsRoute(pool({ id: 'session-1', workspace: '/elsewhere' })));
    const res = await upload({ name: 'a.png', mime: 'image/png', data: fixture('3x2.png').toString('base64') });
    expect(res.status).toBe(409);
    expect(fs.existsSync(attachmentsDir())).toBe(false);
  });

  const remove = () => app.request(`/api/sessions/session-1/attachments?workspace=${encodeURIComponent(workspace)}`, { method: 'DELETE' });

  it('removes what was sent ahead of a conversation that never started', async () => {
    await upload({ name: 'a.png', mime: 'image/png', data: fixture('3x2.png').toString('base64') });
    expect((await remove()).status).toBe(200);
    expect(fs.existsSync(attachmentsDir())).toBe(false);
  });

  it('keeps the files of a saved session that is not open here', async () => {
    await upload({ name: 'a.png', mime: 'image/png', data: fixture('3x2.png').toString('base64') });
    saveSession(createEmptyPlan(), 'An earlier goal', workspace, 'session-1');
    expect((await remove()).status).toBe(404);
    expect(fs.readdirSync(attachmentsDir())).toEqual([`${PNG_SHA}.png`]);
  });

  it('keeps an id that could climb out of the sessions folder inside it', async () => {
    const res = await upload({ name: 'a.png', mime: 'image/png', data: fixture('3x2.png').toString('base64') }, encodeURIComponent('../../escape'));
    expect(res.status).toBe(200);
    expect(fs.existsSync(path.join(workspace, 'escape'))).toBe(false);
    expect(fs.readdirSync(path.join(workspace, '.ordewell', 'sessions'))).toHaveLength(1);
  });
});

describe('an upload through the daemon’s own body cap', () => {
  const TOKEN = 'the-daemons-token';
  let workspace: string;
  let server: http.Server;
  let port: number;

  beforeEach(async () => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-attach-cap-'));
    server = http.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    const admission = { port, token: TOKEN, tokenFile: '/nowhere/server.token' };
    // The real listener at its default cap, 10 MiB.
    server.on('request', createRequestListener(new Hono().route('/api/sessions', attachmentsRoute(pool())), admission));
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  /**
   * POST `body`, or with `headersOnly` declare its length and send none of it:
   * a daemon refusing a body it will not read closes the socket, and a body
   * still being written then fails on the closed pipe instead of answering.
   */
  const post = (body: string, { headersOnly = false, route = 'attachments' } = {}) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port, method: 'POST',
      path: `/api/sessions/session-1/${route}?workspace=${encodeURIComponent(workspace)}`,
      headers: { authorization: bearerHeaderValue(TOKEN), 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, (res) => {
      let data = '';
      res.on('data', (chunk: Buffer) => { data += chunk.toString(); });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
    });
    req.on('error', reject);
    if (headersOnly) req.flushHeaders();
    else req.end(body);
  });

  it('takes an image shrunk to its 5 MiB cap', async () => {
    const res = await post(JSON.stringify({ name: 'big.png', mime: 'image/png', data: padded(fixture('3x2.png'), 5_242_880).toString('base64') }));
    expect(res.status).toBe(200);
    expect((JSON.parse(res.body) as Attachment).bytes).toBe(5_242_880);
  });

  it.each([8 * 1024 * 1024, 20 * 1024 * 1024])('takes a PDF of %i bytes, whose base64 is over the 10 MiB every other body is held to', async (bytes) => {
    const body = JSON.stringify({ name: 'big.pdf', mime: 'application/pdf', data: padded(fixture('one-page.pdf'), bytes).toString('base64') });
    expect(Buffer.byteLength(body)).toBeGreaterThan(10 * 1024 * 1024);
    const res = await post(body);
    expect(res.status).toBe(200);
    expect((JSON.parse(res.body) as Attachment).bytes).toBe(bytes);
  });

  it('refuses a PDF over its 20 MiB cap before reading it, as attachment_too_large, keeping nothing', async () => {
    const body = JSON.stringify({ name: 'huge.pdf', mime: 'application/pdf', data: padded(fixture('one-page.pdf'), 21 * 1024 * 1024).toString('base64') });
    const res = await post(body, { headersOnly: true });
    expect(res.status).toBe(413);
    expect((JSON.parse(res.body) as ErrorBody).code).toBe('attachment_too_large');
    expect(fs.existsSync(path.join(workspace, '.ordewell'))).toBe(false);
  });

  it('holds every other route to 10 MiB', async () => {
    const body = JSON.stringify({ data: 'A'.repeat(10 * 1024 * 1024) });
    const res = await post(body, { headersOnly: true, route: 'messages' });
    expect(res.status).toBe(413);
    expect((JSON.parse(res.body) as ErrorBody).code).toBeUndefined();
  });
});

/** `bytes` followed by zeros, to `length` in all: a header readers still read. */
function padded(bytes: Buffer, length: number): Buffer {
  const out = Buffer.alloc(length);
  bytes.copy(out);
  return out;
}
