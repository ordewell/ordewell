import { describe, expect, it } from 'vitest';
import { bytesWord, deletedWords, freedWords, leftoversNotice, TRIM_AFTER_DAYS, TRIMMED_LOGS_NOTE, trimmedWords } from '../leftoverWords';

describe('leftoverWords', () => {
  it('formats byte sizes across units', () => {
    expect(bytesWord(0)).toBe('0 B');
    expect(bytesWord(512)).toBe('512 B');
    expect(bytesWord(2 * 1024)).toBe('2.0 KB');
    expect(bytesWord(9 * 1024 ** 2)).toBe('9.0 MB');
    expect(bytesWord(3 * 1024 ** 3)).toBe('3.0 GB');
  });

  it('says a size that rounds up to the next unit in that unit', () => {
    expect(bytesWord(1_048_524)).toBe('1023.9 KB');
    expect(bytesWord(1024 ** 2 - 1)).toBe('1.0 MB');
    expect(bytesWord(1_073_689_395)).toBe('1023.9 MB');
    expect(bytesWord(1024 ** 3 - 1)).toBe('1.0 GB');
  });

  it('words freed runs, landed worktrees, or both, and returns null when nothing was freed', () => {
    expect(freedWords({ bytes: 0, runs: 0 })).toBeNull();
    expect(freedWords({ bytes: 512, runs: 1 })).toBe('Freed 512 B from 1 earlier run.');
    expect(freedWords({ bytes: 5 * 1024 ** 2, runs: 3 })).toBe('Freed 5.0 MB from 3 earlier runs.');
    expect(freedWords({ bytes: 1024, runs: 0, worktrees: 1 })).toBe('Freed 1.0 KB from 1 landed task\'s worktree.');
    expect(freedWords({ bytes: 4 * 1024 ** 2, runs: 2, worktrees: 3 }))
      .toBe('Freed 4.0 MB from 2 earlier runs and 3 landed tasks\' worktrees.');
  });

  it('words trimmed session logs with singular and plural counts', () => {
    expect(trimmedWords(undefined)).toBeNull();
    expect(trimmedWords({ bytes: 0, sessions: 0 })).toBeNull();
    expect(trimmedWords({ bytes: 2048, sessions: 1 }))
      .toBe(`Removed 2.0 KB of logs from 1 session unopened for ${TRIM_AFTER_DAYS} days.`);
    expect(trimmedWords({ bytes: 3 * 1024 ** 2, sessions: 2, days: 90 }))
      .toBe('Removed 3.0 MB of logs from 2 sessions unopened for 90 days.');
    expect(TRIMMED_LOGS_NOTE).toBe('Logs removed after a period of inactivity.');
  });

  it('words the sessions deleted, with singular and plural counts, and says it in the notice', () => {
    expect(deletedWords(undefined)).toBeNull();
    expect(deletedWords({ sessions: 0, days: 90 })).toBeNull();
    expect(deletedWords({ sessions: 1, days: 30 })).toBe('Deleted 1 session unused for 30 days.');
    expect(deletedWords({ sessions: 3, days: 90 })).toBe('Deleted 3 sessions unused for 90 days.');
    expect(leftoversNotice({ freed: { bytes: 0, runs: 0 }, trimmed: { bytes: 1024 ** 2, sessions: 1 }, deleted: { sessions: 3, days: 90 }, unmerged: 0, unreadable: 0 }))
      .toBe(`Removed 1.0 MB of logs from 1 session unopened for ${TRIM_AFTER_DAYS} days. Deleted 3 sessions unused for 90 days.`);
  });

  it('points to ordewell leftovers and the desktop Left over list when items wait for the user', () => {
    expect(leftoversNotice({ freed: { bytes: 0, runs: 0 }, unmerged: 0, unreadable: 0 })).toBeNull();

    expect(leftoversNotice({ freed: { bytes: 0, runs: 0 }, unmerged: 1, unreadable: 0 }))
      .toBe('Left for you: 1 earlier run with unmerged work (run `ordewell leftovers`, or see the desktop\'s Left over list).');

    expect(leftoversNotice({ freed: { bytes: 0, runs: 0 }, unmerged: 0, unreadable: 2 }))
      .toBe('Left for you: 2 folders git can no longer read (run `ordewell leftovers`, or see the desktop\'s Left over list).');

    expect(leftoversNotice({
      freed: { bytes: 5 * 1024 ** 2, runs: 3 },
      trimmed: { bytes: 1024 ** 2, sessions: 1 },
      unmerged: 2,
      unreadable: 1,
    })).toBe(
      `Freed 5.0 MB from 3 earlier runs. Removed 1.0 MB of logs from 1 session unopened for ${TRIM_AFTER_DAYS} days. `
      + 'Left for you: 2 earlier runs with unmerged work and 1 folder git can no longer read (run `ordewell leftovers`, or see the desktop\'s Left over list).',
    );
  });
});
