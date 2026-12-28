import { describe, expect, it } from 'vitest';
import { RepeatedFailures } from '../RepeatedFailures';

const bash = (command: string) => ({ name: 'Bash', args: { command } });
const failing = (output: string) => ({ output, success: false });
const times = <T>(n: number, run: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => run(i));

describe('a call that fails the same way again and again (ADR-0057 R4)', () => {
  it('is told at the fifth time, whatever ran between and whatever its numbers say, then at each doubling', () => {
    const seen = new RepeatedFailures();
    const told = times(20, (i) => {
      seen.ended(bash(`edit ${i}`), { output: '', success: true });
      return seen.ended(bash('npm test'), failing(`1 failed in ${i}.4s`));
    });
    expect(told.flatMap((n) => n ?? [])).toEqual([5, 10, 20]);
  });

  it('starts again once it passes or fails another way', () => {
    const seen = new RepeatedFailures();
    const four = () => times(4, () => seen.ended(bash('npm test'), failing('a')));
    expect([...four(), seen.ended(bash('npm test'), { output: 'ok', success: true }), ...four(), seen.ended(bash('npm test'), failing('b')), ...four()]).toEqual(times(14, () => undefined));
  });

  it.each(['sleep 60; gh pr checks 12', 'gh pr checks 12 --watch', 'Start-Sleep 60; gh pr checks 12'])('is a wait, not a loop, where it sleeps or watches: %s', (command) => {
    const seen = new RepeatedFailures();
    expect(times(20, () => seen.ended(bash(command), failing('pending')))).toEqual(times(20, () => undefined));
  });

  const loops = (args: (i: number) => Record<string, unknown>, output: (i: number) => string = () => 'a', between?: Record<string, unknown>) => {
    const seen = new RepeatedFailures();
    return times(5, (i) => {
      if (between) seen.ended({ name: 'Edit', args: between }, { output: 'ok', success: true });
      return seen.ended({ name: 'Bash', args: args(i) }, failing(output(i)));
    }).at(-1);
  };

  it('is one command whatever the model says of it and however long it allows it', () => {
    expect(loops((i) => ({ command: 'npm test', description: `Run the tests, ${'abcde'[i]}`, timeout: 1000 * i }))).toBe(5);
    expect(loops((i) => ({ command: `npm test -- ${'abcde'[i]}`, description: 'Run the tests' }))).toBeUndefined();
  });

  it('reads one duration in milliseconds, seconds or minutes as the same result', () => {
    expect(loops(() => ({ command: 'npm test' }), (i) => `1 failed\nDuration ${['980ms', '1.02s', '1m 3s', '58s', '1:02'][i]}`)).toBe(5);
  });

  it('counts on where a file edited between says watch or sleep', () => {
    expect(loops(() => ({ command: 'npm test' }), undefined, { file_path: 'src/watch.ts', new_string: 'await sleep(60)' })).toBe(5);
  });

  it.each(['npx vitest --watch=false', 'npx vitest --watch false', 'npx vitest src/watch.test.ts', 'npm start & sleep 5; npm run e2e'])('is no wait: %s', (command) => {
    expect(loops(() => ({ command }))).toBe(5);
  });

  it.each(['gh run watch 12', 'watch gh pr checks', 'until gh pr checks 12; do sleep 5; done', 'sleep $DELAY; gh pr checks 12', 'sleep 1m; gh pr checks 12', 'Start-Sleep -Seconds 45; gh pr checks 12'])('is a wait: %s', (command) => {
    expect(loops(() => ({ command }))).toBeUndefined();
  });

  it('counts nothing for a call that succeeds each time', () => {
    const seen = new RepeatedFailures();
    expect(times(20, () => seen.ended(bash('git status'), { output: 'clean', success: true }))).toEqual(times(20, () => undefined));
  });
});
