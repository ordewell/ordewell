import { expect, it, vi } from 'vitest';

const started = vi.hoisted(() => [] as unknown[]);
vi.mock('child_process', async (original) => ({
  ...await original<typeof import('child_process')>(),
  execFile: (_file: string, _args: string[], options: { windowsHide?: boolean }, done: (err: null, stdout: string, stderr: string) => void) => {
    started.push(options.windowsHide);
    done(null, '', '');
  },
}));

import { run } from '../run';

// A daemon with no console, as `ordewell plan` starts one, would have Windows open a window for each of the planner's commands.
it('opens no console window for a planner\'s command', async () => {
  await run('git', ['status'], { timeout: 5_000 });
  expect(started).toEqual([true]);
});
