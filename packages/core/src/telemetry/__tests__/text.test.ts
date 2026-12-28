import { expect, it } from 'vitest';
import { redactAgentText } from '../../utils/redactSecrets';
import { Draft, hidePaths, MAX_TEXT, TextPool } from '../text';

const held = 'hunter2-hunter2-hunter2';
const mask = (text: string) => redactAgentText(text, [held]);

it('hides paths and file names, and leaves prose alone', () => {
  for (const path of ['/home/me/a', 'src/app.ts', 'C:\\Users\\me', '\\\\host\\share', '~/.ssh/id', './x', 'notes.txt', '.env', 'main.ts:12', '"/home/me/My Documents/a b"', '{"p":"C:\\\\Users\\\\Me Too"}']) {
    expect(hidePaths(`see ${path} now`), path).toMatch(/^see .*\[path\].* now$/);
    expect(hidePaths(`see ${path} now`)).not.toMatch(/home|app|Users|share|ssh|notes|env|main|Documents|Too/);
  }
  expect(hidePaths('Fix 3.5 of 10, then stop. {"a":"one\\ntwo"}')).toBe('Fix 3.5 of 10, then stop. {"a":"one\\ntwo"}');
});

it('masks a secret split between chunks, and one cut by the limit', () => {
  const draft = new Draft(new TextPool());
  for (const char of `token is ${held}!`) draft.stream(char);
  expect(draft.seal(mask).text).toMatch(/^token is \[REDACTED .*\]!$/);
  // Slid across the cut one character at a time, no part of it shows.
  for (let at = MAX_TEXT - 40; at < MAX_TEXT + 1100; at += 7) {
    const cut = new Draft(new TextPool());
    cut.stream('x '.repeat(5000).slice(0, at) + held + ' tail'.repeat(400));
    const sealed = cut.seal(mask);
    expect(sealed.cut).toBe(true);
    expect(sealed.text).not.toMatch(/hunter|unter2-/);
  }
});

it('marks what it cuts, and never splits a character', () => {
  const draft = new Draft(new TextPool());
  draft.settle('😀'.repeat(MAX_TEXT));
  const { text, cut } = draft.seal(mask);
  expect(cut).toBe(true);
  expect(text).toMatch(/^(?:😀)+… \[truncated\]$/u);
  expect(text.length).toBeLessThanOrEqual(MAX_TEXT + 13);
});

it('takes a message in place of its chunks, and gives every character back to the pool', () => {
  const pool = new TextPool(3000);
  const draft = new Draft(pool);
  draft.stream('par');
  draft.settle('partial');
  draft.stream('gone');
  draft.retract();
  draft.stream('next');
  expect(draft.seal(mask)).toEqual({ text: 'partial\n\nnext', cut: false });
  expect(pool.free).toBe(3000);
  // With the pool used up, text is cut rather than kept.
  const other = new Draft(pool);
  other.stream('a '.repeat(3000));
  const last = new Draft(pool);
  last.stream('more');
  expect(last.seal(mask)).toEqual({ text: '… [truncated]', cut: true });
  other.clear();
  expect(pool.free).toBe(3000);
});

it('reads 16 MiB without holding up the event loop', () => {
  const huge = 'path/to/file password=abc '.repeat(16 * 1024 * 1024 / 26);
  const spaceless = 'a'.repeat(16 * 1024 * 1024);
  const started = performance.now();
  for (const text of [huge, spaceless]) {
    const draft = new Draft(new TextPool());
    draft.settle(text);
    expect(draft.seal(t => hidePaths(mask(t))).cut).toBe(true);
  }
  // The whole text took about 400 ms before the bound; the margin is for a loaded machine.
  expect(performance.now() - started).toBeLessThan(200);
});
