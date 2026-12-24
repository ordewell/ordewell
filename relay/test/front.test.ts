import { env } from 'cloudflare:workers';
import { listDurableObjectIds } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import vectors from '../../protocol/vectors/wire.json';
import {
  HOST, connect, connectHeader, freshNonce, identity, nowSeconds, open, request, withinOneMinute,
} from './helpers';

const rooms = async () => (await listDurableObjectIds(env.ROOM)).length;

// Rooms other tests made stay; a refusal must add none.
let before = 0;
beforeEach(async () => {
  before = await rooms();
});

/** A computer's room, and the room's key, which is the computer's own. */
async function computer() {
  const signer = await identity();
  return { signer, room: signer.key };
}

describe('the front Worker', () => {
  it('serves GET /v1/connect and nothing else', async () => {
    expect((await request({ path: '/' })).status).toBe(404);
    expect((await request({ path: '/v1/connect/extra' })).status).toBe(404);
    expect((await request({ path: '/v1/push/send' })).status).toBe(404);
    expect((await request({ method: 'POST' })).status).toBe(404);
    expect(await rooms()).toBe(before);
  });

  it('asks for an upgrade with 426', async () => {
    const { signer, room } = await computer();
    const response = await request({ upgrade: false, header: await connectHeader({ signer, role: 'computer', room }) });
    expect(response.status).toBe(426);
    expect(response.headers.get('Upgrade')).toBe('websocket');
  });

  it('refuses a request with no header, or a malformed one, with 400', async () => {
    expect((await request({})).status).toBe(400);
    expect((await request({ header: 'nonsense' })).status).toBe(400);
    expect((await request({ header: 'x'.repeat(5000) })).status).toBe(400);
    expect(await rooms()).toBe(before);
  });

  it('refuses a header that names no valid connect with 400', async () => {
    const { signer, room } = await computer();
    const other = await identity();
    // A computer that names another's room, and a push action on the connect path.
    expect((await request({ header: await connectHeader({ signer, role: 'computer', room: other.key }) })).status).toBe(400);
    const push = (await connectHeader({ signer, role: 'computer', room })).replace('action=connect', 'action=push.send');
    expect((await request({ header: push })).status).toBe(400);
    expect(await rooms()).toBe(before);
  });

  it('refuses a good signature that is too old or too far ahead with 401', async () => {
    const { signer, room } = await computer();
    const old = await connectHeader({ signer, role: 'computer', room, ts: nowSeconds() - 61 });
    const ahead = await connectHeader({ signer, role: 'computer', room, ts: nowSeconds() + 61 });
    expect((await request({ header: old })).status).toBe(401);
    expect((await request({ header: ahead })).status).toBe(401);
    expect(await rooms()).toBe(before);
  });

  it('lets in a signature at the edge of the window', async () => {
    const { signer, room } = await computer();
    const peer = await open({ signer, role: 'computer', room, ts: nowSeconds() - 55 });
    expect((await peer.nextControl()).type).toBe('ready');
  });

  it('refuses a signature made by another key with 401', async () => {
    const { room } = await computer();
    const impostor = await identity();
    const header = await connectHeader({ signer: impostor, role: 'computer', room, key: room });
    expect((await request({ header })).status).toBe(401);
    expect(await rooms()).toBe(before);
  });

  it('refuses a signature made for another role with 401', async () => {
    const { signer, room } = await computer();
    // The computer's key signs a phone connect, and the header claims a computer one.
    const header = await connectHeader({ signer, role: 'computer', room, signedRole: 'phone' });
    expect((await request({ header })).status).toBe(401);
    expect(await rooms()).toBe(before);
  });

  it('refuses a signature made for another relay with 401', async () => {
    const { signer, room } = await computer();
    const header = await connectHeader({ signer, role: 'computer', room, host: 'relay.example.com' });
    expect((await request({ header })).status).toBe(401);
    expect((await request({ header, host: 'relay.example.com' })).status).toBe(101);
    expect(await rooms()).toBe(before + 1);
  });

  it('refuses a field changed after signing with 401', async () => {
    const { signer, room } = await computer();
    const header = await connectHeader({ signer, role: 'computer', room });
    const other = freshNonce();
    expect((await request({ header: header.replace(/nonce=[^;]+/, `nonce=${other}`) })).status).toBe(401);
    expect(await rooms()).toBe(before);
  });

  it('verifies the documented vector, and refuses it as stale at the relay\'s clock', async () => {
    // The vector's key signed it in 2026; today it is outside the window, and the host is the vector's.
    const [valid] = vectors.auth.valid;
    const response = await request({ header: valid.header, host: valid.host });
    expect(response.status).toBe(401);
    expect(HOST).toBe(valid.host);
    expect(await rooms()).toBe(before);
  });

  it('rate-limits by key before it touches a room, and not another key', async () => {
    await withinOneMinute();
    const { signer, room } = await computer();
    const statuses: number[] = [];
    for (let i = 0; i < 30; i++) {
      const result = await connect({ signer, role: 'computer', room });
      statuses.push('refused' in result ? result.refused.status : 101);
    }
    expect(statuses).toContain(429);
    expect(statuses.indexOf(429)).toBeGreaterThan(0);

    const fresh = await computer();
    expect((await connect({ signer: fresh.signer, role: 'computer', room: fresh.room }))).toHaveProperty('peer');
  });
});
