import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OFFICIAL_RELAY_URL, bearerHeaderValue, type TypedCodeResponse } from '@ordewell/core';
import { startComputer, type Computer } from './linkHarness';
import { TestPhone, until } from './testPhone';
import { TestRelay } from './testRelay';
import { Phones } from '../phones';

let relay: TestRelay;
let computer: Computer;

beforeEach(async () => {
  relay = await TestRelay.start();
  relay.codes = new Map();
  computer = await startComputer(relay);
});
afterEach(async () => {
  await computer.stopAll();
  await relay.stop();
});

/** The call as Desktop and the terminal make it. */
async function askForCode(id: string): Promise<{ status: number; body: TypedCodeResponse & { error?: string; code?: string } }> {
  const response = await fetch(`http://127.0.0.1:${computer.port}/api/phones/pair/${id}/code`, { method: 'POST', headers: { authorization: bearerHeaderValue(computer.token) } });
  return { status: response.status, body: await response.json() as TypedCodeResponse };
}

describe('a pairing code to type (ADR-0088)', () => {
  it('gives a phone that has only the code the same invite as the QR code, and pairs it', async () => {
    const { id, uri } = computer.phones.pair();
    const { status, body } = await askForCode(id);
    expect(status).toBe(200);
    expect(body.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{12}$/);

    const phone = new TestPhone();
    expect(await phone.type(relay.url, body.code)).toBe(uri);
    await phone.pair(await phone.type(relay.url, body.code), 'Typed');
    await until(() => computer.store.phones().length === 1, 'the phone to be listed');
    expect(computer.store.phones()[0].name).toBe('Typed');
  });

  it('gives the relay nothing it can read: no secret, no key, no name', async () => {
    const { id, uri } = computer.phones.pair();
    await askForCode(id);
    const [[address, sealed]] = [...relay.codes!];
    const held = `${address} ${sealed} ${Buffer.from(sealed, 'base64url').toString('latin1')}`;
    for (const [name, value] of new URL(uri).searchParams) if (value.length > 3) expect(held, name).not.toContain(value);
    expect(Buffer.from(sealed, 'base64url')).toHaveLength(1040);
  });

  it('names the relay to type into the phone, unless it is the one the app knows', async () => {
    const { id } = computer.phones.pair();
    expect((await askForCode(id)).body.relay).toBe(relay.url);
    const told = async (url: string) => {
      const phones = new Phones({ relay: url, store: computer.store, leave: async () => undefined });
      await computer.link.stop();
      return (await phones.typedCode(phones.pair().id))?.relay;
    };
    expect(await told('wss://relay.example/mine')).toBe('relay.example/mine');
    expect(await told(OFFICIAL_RELAY_URL)).toBeUndefined();
  });

  it('makes none for an invite that is over, and leaves nothing at the relay', async () => {
    const { id } = computer.phones.pair();
    computer.phones.endInvite(id);
    expect((await askForCode(id)).status).toBe(409);
    expect(relay.codes!.size).toBe(0);
  });

  it('makes none for an invite a newer one replaced, and never the newer one\'s', async () => {
    const { id } = computer.phones.pair();
    computer.phones.pair();
    expect((await askForCode(id)).status).toBe(409);
    expect(relay.codes!.size).toBe(0);
  });

  it('leaves nothing for an invite that ended while the code was being made', async () => {
    const { id } = computer.phones.pair();
    const asked = askForCode(id);
    await new Promise((resolve) => setTimeout(resolve, 30));
    computer.phones.endInvite(id);
    expect((await asked).status).toBe(409);
    expect(relay.codes!.size).toBe(0);
  });

  it.each([
    ['a relay from before typed codes', () => { relay.codes = undefined; }, 'No code to type: this relay does not offer them yet.'],
    ['a relay whose zone lets only connects by', () => { relay.refuseCodeWith = [403]; }, 'No code to type: this relay does not offer them yet.'],
    ['a relay that takes no more', () => { relay.refuseCodeWith = [429, 'code-limit']; }, 'No code to type: the relay takes no more for now. Try again in a minute.'],
    ['a relay that takes no more this minute', () => { relay.refuseCodeWith = [429, 'code-limit', '60']; }, 'No code to type: the relay takes no more for now. Try again in a minute.'],
    ['a relay whose day is used up', () => { relay.refuseCodeWith = [429, 'day-full', '3600']; }, 'No code to type: the relay takes no more for now. Try again in 60 minutes.'],
    ['a relay that is stopped', () => { relay.refuseCodeWith = [503, 'stopped']; }, 'No code to type: the relay did not answer.'],
  ])('says so in one calm line on %s, and the QR code still pairs', async (_name, change, message) => {
    change();
    const { id, uri } = computer.phones.pair();
    const { status, body } = await askForCode(id);
    expect({ status, ...body }).toEqual({ status: 409, error: message, code: 'typed_code_unavailable' });

    await new TestPhone().pair(uri, 'Scanned');
    await until(() => computer.store.phones().length === 1, 'the phone to be listed');
  });

  it('refuses a phone that asks for one', async () => {
    const phone = await computer.pairedPhone('Mine');
    const { id } = computer.phones.pair();
    expect((await phone.call('POST', `/api/phones/pair/${id}/code`)).status).toBe(403);
  });
});
