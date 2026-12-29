import { describe, expect, it } from 'vitest';
import { EXAMPLE_GOALS, exampleGoalsFor } from '../exampleGoals';

describe('exampleGoalsFor', () => {
  it('offers three goals for a folder with code, the first of which changes nothing', () => {
    const goals = exampleGoalsFor({ status: 'ready', code: true });
    expect(goals).toHaveLength(3);
    expect(goals[0]).toBe('Review this project and list the five riskiest places. Change no files.');
  });

  it('offers a folder with files but no code goals about its files, and nothing about tests', () => {
    const goals = exampleGoalsFor({ status: 'ready' });
    expect(goals).toHaveLength(3);
    expect(goals[0]).toBe('List what is unclear or out of date in these files. Change no files.');
    expect(goals.join(' ')).not.toMatch(/\btests?\b|\bcode\b/i);
  });

  it('offers an empty folder goals that need nothing in it', () => {
    const goals = exampleGoalsFor({ status: 'no-repo', emptyFolder: true });
    expect(goals).toHaveLength(3);
    expect(goals.join(' ')).not.toMatch(/this project|README|review|\btests?\b/i);
  });

  it('offers none before the folder has been read, or where it could not be', () => {
    expect(exampleGoalsFor(undefined)).toEqual([]);
    expect(exampleGoalsFor(null)).toEqual([]);
    expect(exampleGoalsFor({ status: 'failed' })).toEqual([]);
  });

  it('keeps every goal to one short line', () => {
    for (const goal of EXAMPLE_GOALS) expect(goal.length).toBeLessThanOrEqual(76);
  });
});
