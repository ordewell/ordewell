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

  it('counts nothing for a call that succeeds each time', () => {
    const seen = new RepeatedFailures();
    expect(times(20, () => seen.ended(bash('git status'), { output: 'clean', success: true }))).toEqual(times(20, () => undefined));
  });
});
