import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { startRelayLink } from '../start';

const admission = { port: 1, token: 't', tokenFile: 'token' };
const files = join(homedir(), '.ordewell', 'e2e');
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it.each([undefined, '', '  '])('does nothing with no relay set (%j): no link and no file, however long it runs', (value) => {
  vi.useFakeTimers();
  const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const { phones } = startRelayLink(createServer(), admission, () => false, value);

  vi.advanceTimersByTime(3_600_000);
  expect(phones.list()).toEqual({ relay: null, link: 'off', remote: { on: false }, phones: [] });
  expect(said).not.toHaveBeenCalled();
  expect(existsSync(files)).toBe(false);
});

it.each([
  'relay.example', 'https://relay.example', 'ws://relay.example', 'wss://me:hunter2@relay.example', 'wss://relay.example/?key=hunter2',
  // The iPhone refuses these in a code, so a computer on one could pair no phone.
  'wss://my_relay.example', 'wss://[2001:db8::1]:8443', 'wss://relay.example/a%20b',
])(
  'connects to nothing for %s, and says why without repeating it', (value) => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { phones } = startRelayLink(createServer(), admission, () => false, value);

    expect(phones.list()).toMatchObject({ relay: null, link: 'off', remote: { on: false, setIn: 'the environment Ordewell was started in' } });
    expect(phones.list().problem).toMatch(/ORDEWELL_RELAY_URL/);
    expect(said.mock.calls.join(' ')).toMatch(/ORDEWELL_RELAY_URL/);
    expect(said.mock.calls.join(' ')).not.toMatch(/hunter2/);
    expect(existsSync(files)).toBe(false);
  });
