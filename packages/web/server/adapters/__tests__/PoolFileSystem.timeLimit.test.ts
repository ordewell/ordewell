import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PoolFileSystem } from '../PoolFileSystem';
import type { ExecResult } from '../run';

const child = vi.hoisted(() => ({ rg: true, stdout: '' }));

vi.mock('../run', () => ({
  run: async (file: string, args: string[]): Promise<ExecResult> => {
    const probe = args[0] === '--version' || args[0] === '-P';
    if (probe) return { stdout: '', stderr: '', code: file === 'rg' && !child.rg ? null : 0, timedOut: false, signal: null };
    return { stdout: child.stdout, stderr: '', code: 1, timedOut: true, signal: 'SIGTERM' };
  },
}));

describe('a search killed at its time limit', () => {
  let root: string;
  beforeEach(() => { root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-pfs-limit-'))); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  it.each([['ripgrep', true], ['grep and find', false]])('never reads as no matches with %s', async (_, rg) => {
    Object.assign(child, { rg, stdout: '' });
    const planner = new PoolFileSystem(root);
    for (const outcome of [await planner.grep('x'), await planner.glob('**/*.ts'), await planner.findSymbol('x')]) {
      expect(outcome.success).toBe(false);
      expect(outcome.output).toContain('time limit');
      expect(outcome.output).not.toMatch(/output_mode|include/);
    }
  });

  it.each([['ripgrep', true], ['find', false]])('gives the files %s had listed, and says there may be more', async (_, rg) => {
    Object.assign(child, { rg, stdout: `${path.join(root, 'a.ts')}\n${path.join(root, 'half')}` });
    const outcome = await new PoolFileSystem(root).glob('**/*.ts');
    expect(outcome).toMatchObject({ success: true, truncated: true });
    expect(outcome.output.split('\n')[0]).toBe('a.ts');
    expect(outcome.output).not.toContain('half');
    expect(outcome.output).toContain('there may be more');
  });
});
