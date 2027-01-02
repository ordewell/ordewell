import { beforeEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import { globTool } from '../glob';
import { grepTool } from '../grep';
import { runTool } from '../run';
import type { ExecResult } from '../search';
import { scratch } from './helpers';

const found = vi.hoisted(() => ({ rg: true, result: undefined as ExecResult | undefined }));

vi.mock('../search', async (importActual) => ({
  ...await importActual<typeof import('../search')>(),
  hasRipgrep: async () => found.rg,
  runSearch: async () => found.result,
}));

const stopped = (stdout: string): ExecResult => ({ stdout, stderr: '', code: 1, timedOut: true });

describe('a search killed at its time limit', () => {
  beforeEach(() => { found.rg = true; });

  it('is told from one that ended by itself', async () => {
    const { runSearch } = await vi.importActual<typeof import('../search')>('../search');
    const s = scratch();
    const run = (script: string, timeout: number) =>
      runSearch(process.execPath, ['-e', script], { cwd: s.worktree, env: process.env, signal: s.context.signal, timeout });
    expect(await run('setTimeout(() => {}, 60_000)', 200)).toMatchObject({ code: 1, timedOut: true });
    expect(await run('process.exit(1)', 30_000)).toMatchObject({ code: 1, timedOut: false });
  });

  it('is told the same way where only the rows asked for are held', async () => {
    const { runSearch } = await vi.importActual<typeof import('../search')>('../search');
    const s = scratch();
    const run = (script: string, timeout: number, signal = s.context.signal) =>
      runSearch(process.execPath, ['-e', script], { cwd: s.worktree, env: process.env, signal, timeout, keep: (row) => row.startsWith('a') });
    // The half row a killed program leaves is no row.
    expect(await run('process.stdout.write("a1\\nb1\\na2\\nahalf"); setTimeout(() => {}, 60_000)', 2_000)).toMatchObject({ stdout: 'a1\na2\n', timedOut: true });
    expect(await run('process.stdout.write("b1\\nalast"); process.exit(1)', 30_000)).toMatchObject({ stdout: 'alast\n', code: 1, timedOut: false });
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 200);
    expect(await run('setTimeout(() => {}, 60_000)', 30_000, abort.signal)).toMatchObject({ code: 1, timedOut: false });
    expect(await runSearch('ordewell-no-such-program', [], { cwd: s.worktree, env: process.env, signal: s.context.signal, keep: () => true })).toMatchObject({ code: null });
  });

  it('is an error when it found nothing yet, never "no matches"', async () => {
    const { context } = scratch();
    found.result = stopped('');
    for (const [tool, args] of [[grepTool, { pattern: 'x' }], [globTool, { pattern: '*.ts' }]] as const) {
      const result = await runTool(tool, args, context);
      expect(result.isError, tool.name).toBe(true);
      expect(result.text, tool.name).toContain('time limit');
    }
  });

  it('lists the whole rows it printed, and says there may be more', async () => {
    const { context, worktree } = scratch();
    const a = path.join(worktree, 'a.ts');
    found.result = stopped(`${a}:1:x\n${path.join(worktree, 'half')}`);
    expect((await runTool(grepTool, { pattern: 'x' }, context)).text)
      .toBe('a.ts:1: x\n(Showing 1 of the 1 matches found before the search was stopped at its time limit; there may be more. Narrow with path or glob.)');
    found.result = stopped(`${a}\n${path.join(worktree, 'half')}`);
    expect((await runTool(globTool, { pattern: '*.ts' }, context)).text)
      .toBe('a.ts\n(Showing 1 of the 1 files found before the search was stopped at its time limit; there may be more. Narrow the pattern or path.)');
  });

  it('keeps the last whole row of the grep fallback under an anchored glob', async () => {
    const { context, worktree } = scratch();
    found.rg = false;
    found.result = stopped(`${path.join(worktree, 'src', 'a.ts')}:1:x\n`);
    expect((await runTool(grepTool, { pattern: 'x', glob: 'src/*.ts' }, context)).text).toContain('src/a.ts:1: x\n(Showing 1 of the 1 matches');
  });
});
