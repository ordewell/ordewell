import type { InputEvent } from 'electron';
import { expect, it, vi } from 'vitest';
import { Presence } from '../presence';

const input = (type: string, at: Record<string, number> = {}) => ({ type, ...at }) as unknown as InputEvent;
const REQUEST = { method: 'POST', path: '/api/server/active' };

it('says somebody is here at a key or a click, once in a while', () => {
  const call = vi.fn(async () => ({}));
  const presence = new Presence(call);
  presence.used(input('keyDown'));
  presence.used(input('mouseDown'));
  expect(call.mock.calls).toEqual([[undefined, REQUEST]]);
});

it('says so to the machine whose folder the window shows, too', () => {
  const call = vi.fn(async () => ({}));
  new Presence(call).used(input('keyDown'), 'studio');
  expect(call.mock.calls).toEqual([[undefined, REQUEST], ['studio', REQUEST]]);
});

it('takes a pointer for somebody only once it moves', () => {
  const call = vi.fn(async () => ({}));
  const presence = new Presence(call);
  for (let i = 0; i < 3; i++) presence.used(input('mouseMove', { x: i, globalX: 5, globalY: 5 }));
  expect(call).not.toHaveBeenCalled();
  presence.used(input('mouseMove', { x: 0, globalX: 6, globalY: 5 }));
  expect(call).toHaveBeenCalledTimes(1);
});
