import { describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { VsCodeFileSystem } from '../VsCodeFileSystem';

/** What a subplanner's filesystem, rooted in its task's worktree, reads sealed of the checkout that worktree was cut from (ADR-0036 S1). */
describe.skipIf(process.platform === 'win32')('a child plan\'s filesystem', () => {
  it('reads the repository\'s history sealed, and not without the checkout named', async (ctx) => {
    const checkout = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-vscode-child-fs-')));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: checkout, stdio: 'ignore' });
    const adapters: VsCodeFileSystem[] = [];
    try {
      git('init', '-q');
      git('-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'the first commit');
      const worktree = path.join(checkout, '.ordewell', 'worktrees', 'run', '1-part');
      git('worktree', 'add', '-q', '--detach', worktree);
      const root = new VsCodeFileSystem(checkout);
      const child = root.rootedAt(worktree, { stateRoot: checkout, repos: () => ['.'] });
      const alone = root.rootedAt(worktree);
      adapters.push(root, child, alone);
      if (!(await child.canSeal())) ctx.skip();
      const command = 'for n in 1; do git log --format=%s; done';
      expect((await child.bash(command)).output).toContain('the first commit');
      expect((await alone.bash(command)).output).not.toContain('the first commit');
    } finally {
      for (const adapter of adapters) adapter.endSession();
      fs.rmSync(checkout, { recursive: true, force: true });
    }
  });
});
