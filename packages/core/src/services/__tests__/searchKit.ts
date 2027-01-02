import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach } from 'vitest';
import { removeDir } from '../../testEnv';
import { withPath } from '../../utils/shellPath';
import { runSearch } from '../harness/ordewell/tools/search';
import type { PlannerSearchHost } from '../plannerSearch';
import { researchToolsPath, resolveResearchShell } from '../researchShell';
import { GREP_PCRE_PROBE_ARGS, grepRegexFromProbe } from '../ripgrepArgs';

/** Whether to test with rg. CI names it in ORDEWELL_REQUIRE_TOOLS: there a missing rg fails the tests instead of skipping them. */
export const haveRg = (process.env.ORDEWELL_REQUIRE_TOOLS ?? '').split(/[\s,]+/).includes('rg') || (() => {
  try { execFileSync('rg', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
})();

const made: string[] = [];
afterEach(async () => {
  await Promise.all(made.splice(0).map((dir) => removeDir(dir)));
});

export function scratch(): string {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'ordewell-search-')));
  made.push(dir);
  return dir;
}

export function put(root: string, file: string, content = 'needle\n'): void {
  mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
  writeFileSync(path.join(root, file), content);
}

export const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, stdio: 'ignore' });

export function plannerHost(workspace: string, ripgrep: boolean): PlannerSearchHost & { fallbackRegex: () => Promise<ReturnType<typeof grepRegexFromProbe>> } {
  // On Windows find and grep are Git's, beside the research shell, as the adapters find them.
  const env = withPath(process.env, researchToolsPath(resolveResearchShell(), process.env.PATH));
  const run: PlannerSearchHost['run'] = (file, args, opts) =>
    runSearch(file, args, { ...opts, env: opts.env ?? env, signal: new AbortController().signal });
  const fallbackRegex = () => run('grep', GREP_PCRE_PROBE_ARGS, { cwd: workspace, timeout: 5_000 }).then((r) => grepRegexFromProbe(r.code));
  return { workspace, env, ripgrep, run, fallbackRegex };
}
