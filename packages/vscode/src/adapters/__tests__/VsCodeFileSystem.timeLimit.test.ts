import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { VsCodeFileSystem } from '../VsCodeFileSystem';

const hidden = vi.hoisted(() => [] as unknown[]);
vi.mock('child_process', async (importActual) => ({
  ...await importActual<typeof import('child_process')>(),
  // How Node calls back for a child it killed at `timeout`: no exit code, and `killed`.
  execFile: (_file: string, args: string[], opts: { windowsHide?: boolean }, done: (err: Error | null, stdout: string, stderr: string) => void) => {
    hidden.push(opts.windowsHide);
    if (args[0] === '--version') done(null, 'ripgrep', '');
    else done(Object.assign(new Error('Command failed'), { killed: true, code: null, signal: 'SIGTERM' }), '', '');
    return { once: () => undefined };
  },
}));

describe('a search VS Code killed at its time limit', () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-vscode-limit-')); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  it('never reads as no matches', async () => {
    const outcome = await new VsCodeFileSystem(root).grep('x');
    expect(outcome.success).toBe(false);
    expect(outcome.output).toContain('time limit');
    expect(outcome.output).not.toMatch(/output_mode|include/);
  });

  it('opens no console window on Windows for the planner\'s commands', async () => {
    hidden.length = 0;
    await new VsCodeFileSystem(root).grep('x');
    expect(hidden.length).toBeGreaterThan(0);
    expect(hidden.every((value) => value === true)).toBe(true);
  });
});
