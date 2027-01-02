import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach } from 'vitest';
import { removeDir } from '../../../../../testEnv';
import { envValue } from '../../../../../utils/shellPath';
import type { ToolContext } from '../types';

const made: string[] = [];

afterEach(async () => {
  await Promise.all(made.splice(0).map((dir) => removeDir(dir)));
});

/** A PATH that has git and grep but no rg, so the fallback runs whatever the host has. Windows links no program without a privilege, and keeps rg in a folder of its own. */
export function pathWithoutRg(root: string): string {
  if (process.platform === 'win32') return (envValue(process.env, 'PATH') ?? '').split(path.delimiter).filter((dir) => dir && !existsSync(path.join(dir, 'rg.exe'))).join(path.delimiter);
  const bin = path.join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  for (const tool of ['grep', 'git']) {
    const real = execFileSync('which', [tool], { encoding: 'utf8' }).trim();
    if (!existsSync(path.join(bin, tool))) symlinkSync(real, path.join(bin, tool));
  }
  return bin;
}

/** A worktree and an output directory beside it (never inside), under a scratch directory of their own. */
export function scratch(): { root: string; worktree: string; outputDir: string; context: ToolContext } {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'ordewell-tools-')));
  made.push(root);
  const worktree = path.join(root, 'worktree');
  const outputDir = path.join(root, 'data', 'tool-output');
  mkdirSync(worktree, { recursive: true });
  return { root, worktree, outputDir, context: { worktree, outputDir, signal: new AbortController().signal, env: process.env } };
}
