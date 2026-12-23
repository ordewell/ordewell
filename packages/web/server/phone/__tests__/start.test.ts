import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { startRelayLink } from '../start';

const admission = { port: 1, token: 't', tokenFile: 'token' };
const files = join(homedir(), '.ordewell', 'e2e');
afterEach(() => { vi.restoreAllMocks(); });

it.each([undefined, '', '  '])('does nothing with no relay set (%j): no link, no timer, no file', (value) => {
  const timer = vi.spyOn(globalThis, 'setInterval');
  const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const { link, phones } = startRelayLink(createServer(), admission, value);

  expect(link).toBeUndefined();
  expect(phones.list()).toEqual({ relay: null, link: 'off', phones: [] });
  expect(timer).not.toHaveBeenCalled();
  expect(said).not.toHaveBeenCalled();
  expect(existsSync(files)).toBe(false);
});

it.each(['relay.example', 'https://relay.example', 'ws://relay.example', 'wss://me:hunter2@relay.example', 'wss://relay.example/?key=hunter2'])(
  'connects to nothing for %s, and says why without repeating it', (value) => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { link, phones } = startRelayLink(createServer(), admission, value);

    expect(link).toBeUndefined();
    expect(phones.list().problem).toMatch(/ORDEWELL_RELAY_URL/);
    expect(said.mock.calls.join(' ')).toMatch(/ORDEWELL_RELAY_URL/);
    expect(said.mock.calls.join(' ')).not.toMatch(/hunter2/);
    expect(existsSync(files)).toBe(false);
  });
