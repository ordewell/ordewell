import { expect, it } from 'vitest';
import { ORDEWELL_TOOL_NAMES } from '../services/harness/ordewellBinding';
import { ORDEWELL_SETTABLE_ENV } from '../services/settingsEnvAllowlist';

// Only a person at the computer turns remote access on or off (ADR-0088): a planner, in its own turn or a
// wake-up's, and a task have these tools and no other.
it('gives no planner and no task a tool for phones or the relay', () => {
  expect(ORDEWELL_TOOL_NAMES).toContain('task_complete');
  expect(ORDEWELL_TOOL_NAMES.filter((name) => /phone|relay|remote|pair/.test(name))).toEqual([]);
});

it('takes no relay in a settings update, from anybody', () => {
  expect(ORDEWELL_SETTABLE_ENV).not.toContain('ORDEWELL_RELAY_URL');
});
