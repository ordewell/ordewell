import { EventEmitter } from 'events';
import type { ChildProcess } from 'child_process';
import { expect, it, vi } from 'vitest';

const started = vi.hoisted(() => [] as Array<{ file: string; windowsHide: unknown }>);
vi.mock('child_process', async (original) => ({
  ...await original<typeof import('child_process')>(),
  execFile: (file: string, _args: string[], options: { windowsHide?: boolean }) => { started.push({ file, windowsHide: options.windowsHide }); },
}));

import { killTree } from '../processTree';

// A daemon with no console, as `ordewell run` starts one, would have Windows open a window for `taskkill` at the end of every task.
it('stops a runner without opening a console window', () => {
  const runner = Object.assign(new EventEmitter(), { pid: 4242, killed: false, exitCode: null, signalCode: null });
  killTree(runner as unknown as ChildProcess, { platform: 'win32' });
  runner.emit('exit', 0);
  expect(started).toEqual([{ file: 'taskkill', windowsHide: true }]);
});
