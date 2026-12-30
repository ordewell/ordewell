import { describe, expect, it } from 'vitest';
import { HeldRunnerList } from '../runnerChoice';

describe('the runner switches a new session still owes', () => {
  // The daemon keeps the last runner on, so the writes must never pass through an empty list.
  it('are written switch-ons first', () => {
    const held = new HeldRunnerList();
    held.send();
    held.toggle('codex', true);
    held.toggle('claude-code', false);
    held.toggle('opencode', true);
    held.toggle('codex', false);
    held.toggle('codex', true);

    expect(held.release()).toEqual([
      { id: 'opencode', enabled: true },
      { id: 'codex', enabled: true },
      { id: 'claude-code', enabled: false },
    ]);
  });
});
