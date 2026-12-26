import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { request as httpRequest } from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DEVICES_FILE, bearerHeaderValue, machineHeaders } from '@ordewell/core';
import { startComputer, type Computer } from './linkHarness';
import { TestRelay } from './testRelay';

/*
 * How a paired phone gives this computer what it needs to push to it, and
 * takes it back (ADR-0088, "Push").
 */

const PATH = '/api/phones/self/push';
const ONE = 'pc1_YGFiY2RlZmdoaWprbG1ub3BxcnN0dXZ3';
const TWO = 'pc1_gGFiY2RlZmdoaWprbG1ub3BxcnN0dXZ3';

let relay: TestRelay;
let computer: Computer;

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  relay = await TestRelay.start();
  computer = await startComputer(relay);
});
afterEach(async () => {
  await computer.stopAll();
  await relay.stop();
  vi.restoreAllMocks();
});

/** What devices.json holds for each phone, by the phone's name. */
const held = () => Object.fromEntries(computer.store.phones().map(({ name, push }) => [name, push]));

/** A request a program on this computer makes, with the daemon's token, to its port. */
function local(method: string, headers: Record<string, string> = {}, body?: unknown): Promise<{ status?: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      host: '127.0.0.1', port: computer.port, method, path: PATH,
      headers: { authorization: bearerHeaderValue(computer.token), 'content-type': 'application/json', ...headers },
    }, (response) => {
      let text = '';
      response.on('data', (chunk: Buffer) => { text += chunk.toString(); });
      response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(text) as Record<string, unknown> }));
    });
    request.on('error', reject);
    request.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

/** The same calls the iPhone's tests make (protocol/README.md). */
const { handover } = JSON.parse(readFileSync(join(__dirname, '../../../../../protocol/vectors/push.json'), 'utf8')) as {
  handover: { name: string; method: 'GET' | 'PUT' | 'DELETE'; path: string; body?: unknown; answer: { status: number; body: Record<string, unknown> } }[];
};

describe('a phone hands over its push credential', () => {
  it('is answered as protocol/vectors/push.json says', async () => {
    const phone = await computer.pairedPhone();
    for (const { name, method, path, body, answer } of handover) expect(await phone.call(method, path, body), name).toEqual(answer);
  });

  it('has it kept with that phone, replaces it, says it is held and takes it back', async () => {
    const phone = await computer.pairedPhone('Mine');
    expect(await phone.call('GET', PATH)).toEqual({ status: 200, body: { held: false } });

    expect(await phone.call('PUT', PATH, { credential: ONE })).toEqual({ status: 200, body: { ok: true } });
    expect(held()).toEqual({ Mine: ONE });
    expect(await phone.call('GET', PATH)).toEqual({ status: 200, body: { held: true } });

    expect((await phone.call('PUT', PATH, { credential: TWO })).status).toBe(200);
    expect(held()).toEqual({ Mine: TWO });

    expect(await phone.call('DELETE', PATH)).toEqual({ status: 200, body: { ok: true } });
    expect(held()).toEqual({ Mine: undefined });
    // Taken back twice, as after an answer that was lost.
    expect((await phone.call('DELETE', PATH)).status).toBe(200);
  });

  it.skipIf(process.platform === 'win32')('keeps the file that holds it the owner\'s alone', async () => {
    const phone = await computer.pairedPhone();
    await phone.call('PUT', PATH, { credential: ONE });
    expect(statSync(join(computer.store.dir, DEVICES_FILE)).mode & 0o777).toBe(0o600);
  });

  it.each([
    ['none', {}], ['one too short', { credential: 'pc1_short' }], ['one that is no text', { credential: [ONE] }],
    ['one that would break the file', { credential: `${ONE}","x":"` }],
  ])('is told no for %s, and keeps the one it gave before', async (_what, body) => {
    const phone = await computer.pairedPhone('Mine');
    await phone.call('PUT', PATH, { credential: ONE });
    expect(await phone.call('PUT', PATH, body)).toMatchObject({ status: 400, body: { code: 'refused' } });
    expect(held()).toEqual({ Mine: ONE });
  });

  // Allowed as a name, and nothing is left of it once it is cleaned to be shown.
  it.each(['\u200b', ' '])('whatever its name: %j', async (name) => {
    const phone = await computer.pairedPhone(name);
    expect((await phone.call('PUT', PATH, { credential: ONE })).status).toBe(200);
    expect(computer.store.phones()).toMatchObject([{ push: ONE }]);
  });

  it('stays connected while it does', async () => {
    const phone = await computer.pairedPhone();
    await phone.call('PUT', PATH, { credential: ONE });
    computer.link.look();
    expect(await phone.responds()).toBe(true);
    expect(relay.told.filter(({ type }) => type === 'revoke')).toEqual([]);
  });
});

describe('another phone\'s credential', () => {
  it('is out of a phone\'s reach, whatever its request names', async () => {
    const mine = await computer.pairedPhone('Mine');
    const other = await computer.pairedPhone('Other');
    await mine.call('PUT', PATH, { credential: ONE });
    const { id } = computer.store.phones().find(({ name }) => name === 'Mine')!;

    // Its own entry is all the route has: what else the body says is not read.
    await other.call('PUT', PATH, { credential: TWO, id, phone: id });
    expect(held()).toEqual({ Mine: ONE, Other: TWO });
    await other.call('DELETE', `${PATH}?id=${id}`);
    expect(held()).toEqual({ Mine: ONE, Other: undefined });
    expect((await other.call('GET', `${PATH}?id=${id}`)).body).toEqual({ held: false });

    for (const method of ['GET', 'PUT', 'DELETE'] as const) {
      const answer = await other.call(method, `/api/phones/${id}/push`, method === 'PUT' ? { credential: TWO } : undefined);
      expect(answer.status, method).toBe(403);
    }
    expect(held()).toEqual({ Mine: ONE, Other: undefined });
  });

  it('is out of reach of a program on the computer that only says it is that phone', async () => {
    const phone = await computer.pairedPhone('Mine');
    await phone.call('PUT', PATH, { credential: ONE });
    const as = machineHeaders(computer.store.phones()[0]);

    for (const headers of [{}, as]) {
      expect(await local('PUT', headers, { credential: TWO })).toMatchObject({ status: 403, body: { code: 'refused' } });
      expect((await local('DELETE', headers)).status).toBe(403);
      expect((await local('GET', headers)).status).toBe(403);
    }
    expect(held()).toEqual({ Mine: ONE });
  });
});

describe('a phone that is removed', () => {
  it('leaves no credential behind, and can hand over none', async () => {
    relay.dishonest = true;
    const phone = await computer.pairedPhone('Mine');
    await phone.call('PUT', PATH, { credential: ONE });
    computer.phones.remove(computer.store.phones()[0].id);
    expect(computer.store.phones()).toEqual([]);

    const before = computer.requests.length;
    void phone.ask('PUT', PATH, { credential: TWO });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(computer.requests).toHaveLength(before);
    expect(computer.store.phones()).toEqual([]);
  });

  it('is not listed again by a request that was already under way, and has no credential when it is paired anew', async () => {
    const phone = await computer.pairedPhone('Mine');
    const [entry] = computer.store.phones();
    await phone.call('PUT', PATH, { credential: ONE });
    // The daemon has the request, and the phone is removed before the file is written.
    const { setPush } = computer.phones;
    vi.spyOn(computer.phones, 'setPush').mockImplementation(function (this: typeof computer.phones, ...given) {
      computer.store.removePhone(entry.id);
      return setPush.apply(computer.phones, given);
    });
    void phone.ask('PUT', PATH, { credential: TWO });
    await vi.waitFor(() => expect(computer.phones.setPush).toHaveReturnedWith(false));
    expect(computer.store.phones()).toEqual([]);

    computer.store.addPhone({ ...entry, id: 'ICEiIyQlJicoKSorLC0uLw' });
    expect(held()).toEqual({ Mine: undefined });
  });
});

describe('the list of phones', () => {
  it('never shows a credential', async () => {
    const phone = await computer.pairedPhone();
    await phone.call('PUT', PATH, { credential: ONE });
    expect(JSON.stringify(computer.phones.list())).not.toContain(ONE);
  });
});
