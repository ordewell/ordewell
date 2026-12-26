import { describe, expect, it } from 'vitest';
import { workElsewhere } from '../Handoff';

const url = 'https://example.test/pull/1';
const named = (summary: string) => workElsewhere({ summary, artifacts: [{ kind: 'url', url }] });

describe('a report that says its branch is empty on purpose (ADR-0055 D6)', () => {
  it.each([
    'This branch is empty on purpose.',
    'All is in the PR. This task\'s own branch is empty on purpose: the work is only there.',
    'The delegated branch stays unchanged, on purpose.',
    'The branch was intentionally left empty.',
    'I left the branch empty\non purpose.',
  ])('is taken: %s', (summary) => expect(named(summary)).toEqual([url]));

  it.each([
    'I left the public API unchanged on purpose.',
    'The branch is not empty on purpose: the commit was lost.',
    'The branch isn\u2019t empty on purpose.',
    'Nobody left the branch empty on purpose.',
    'The branch is hardly empty on purpose.',
    'The tests folder on this branch is unchanged on purpose; a.txt is written.',
    'The branch is empty although I deliberately committed a.txt to it.',
    'The branch is empty and I do not know why, I purposely wrote a.txt.',
    'Check if the branch is empty on purpose.',
  ])('is not: %s', (summary) => expect(named(summary)).toBeNull());
});
