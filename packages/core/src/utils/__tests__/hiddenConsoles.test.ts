import { EventEmitter } from 'events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { ChildProcess } from 'child_process';
import { beforeEach, expect, it, vi } from 'vitest';

const started = vi.hoisted(() => [] as Array<{ file: string; windowsHide: unknown }>);
vi.mock('child_process', async (original) => ({
  ...await original<typeof import('child_process')>(),
  execFile: (file: string, _args: string[], options: { windowsHide?: boolean }) => { started.push({ file, windowsHide: options.windowsHide }); },
  execFileSync: (file: string, _args: string[], options: { windowsHide?: boolean }) => { started.push({ file, windowsHide: options.windowsHide }); return ''; },
}));

import { ensureStateDirIgnored } from '../fsHelpers';
import { killTree } from '../processTree';

beforeEach(() => { started.length = 0; });

// A daemon with no console, as `ordewell run` starts one, would have Windows open a window for `taskkill` at the end of every task.
it('stops a runner without opening a console window', () => {
  const runner = Object.assign(new EventEmitter(), { pid: 4242, killed: false, exitCode: null, signalCode: null });
  killTree(runner as unknown as ChildProcess, { platform: 'win32' });
  runner.emit('exit', 0);
  expect(started).toEqual([{ file: 'taskkill', windowsHide: true }]);
});

it('asks git about the state folder\'s ignore file without opening a console window', () => {
  const root = mkdtempSync(join(tmpdir(), 'ordewell-hidden-'));
  try {
    mkdirSync(join(root, '.ordewell'));
    // What 0.14.11 wrote: rewritten only where git does not track it, so git is asked.
    writeFileSync(join(root, '.ordewell', '.gitignore'), '*\n!.gitignore\n!skills/\n!skills/**\n');
    ensureStateDirIgnored(root);
    expect(started).toEqual([{ file: 'git', windowsHide: true }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
