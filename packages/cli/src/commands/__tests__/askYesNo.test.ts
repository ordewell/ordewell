import { PassThrough } from 'stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { askYesNo } from '../shared';

describe('askYesNo', () => {
  const real = Object.getOwnPropertyDescriptor(process, 'stdin')!;
  let keyboard: PassThrough & { isTTY?: boolean };

  beforeEach(() => {
    keyboard = Object.assign(new PassThrough(), { isTTY: true });
    Object.defineProperty(process, 'stdin', { configurable: true, value: keyboard });
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  });
  afterEach(() => {
    Object.defineProperty(process, 'stdin', real);
    vi.restoreAllMocks();
  });

  it('takes a typed yes', async () => {
    const answer = askYesNo('Delete it?');
    keyboard.write('y\n');
    expect(await answer).toBe(true);
  });

  it('reads a prompt closed unanswered, as Ctrl+D closes it, as no', async () => {
    const answer = askYesNo('Delete it?');
    keyboard.end();
    expect(await answer).toBe(false);
  }, 2000);
});
