import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { removeDir } from '../../testEnv';
import type { GrepOptions } from '../../interfaces/IFileSystem';
import { runSearch } from '../harness/ordewell/tools/search';
import { plannerGlob, plannerGrep, type PlannerSearchHost } from '../plannerSearch';
import { researchToolsPath, resolveResearchShell } from '../researchShell';
import { GREP_PCRE_PROBE_ARGS, grepRegexFromProbe } from '../ripgrepArgs';
import { withPath } from '../../utils/shellPath';

function installed(tool: string): boolean {
  try {
    execFileSync(tool, ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

// CI names rg in ORDEWELL_REQUIRE_TOOLS: there a missing rg fails instead of skipping.
const REQUIRED = new Set((process.env.ORDEWELL_REQUIRE_TOOLS ?? '').split(/[\s,]+/).filter(Boolean));
const haveRg = installed('rg') || REQUIRED.has('rg');

const made: string[] = [];
afterEach(async () => {
  await Promise.all(made.splice(0).map((dir) => removeDir(dir)));
});

function scratch(): string {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'ordewell-planner-search-')));
  made.push(dir);
  return dir;
}

function put(root: string, file: string, content = 'needle\n'): void {
  mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
  writeFileSync(path.join(root, file), content);
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, stdio: 'ignore' });

/** One project's files: a source file and a route in brackets, beside an env file and build output that are ignored. */
function project(root: string): void {
  put(root, '.gitignore', '*.env\nout\\[1]/\n');
  put(root, 'src/a.ts');
  put(root, 'src/app/[id]/page.ts');
  put(root, 'src/k.env');
  put(root, 'out[1]/built.ts');
}

/** Where the planner can be: each answers with its workspace and the project's place in it. */
const LAYOUTS: Record<string, () => { workspace: string; at: string }> = {
  'a repository': () => {
    const workspace = path.join(scratch(), 'proj [1]');
    project(workspace);
    git(workspace, 'init', '-q');
    return { workspace, at: '' };
  },
  'a task worktree': () => {
    const repo = scratch();
    git(repo, 'init', '-q');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'x');
    const workspace = path.join(repo, '.ordewell', 'worktrees', 'run', 'task');
    git(repo, 'worktree', 'add', '-q', workspace);
    put(repo, '.ordewell/.gitignore', '*\n');
    project(workspace);
    return { workspace, at: '' };
  },
  'a worktree elsewhere': () => {
    const repo = scratch();
    git(repo, 'init', '-q');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'x');
    const workspace = path.join(scratch(), 'tree');
    git(repo, 'worktree', 'add', '-q', workspace);
    project(workspace);
    return { workspace, at: '' };
  },
  'a repo group': () => {
    const workspace = scratch();
    project(path.join(workspace, 'api'));
    git(path.join(workspace, 'api'), 'init', '-q');
    return { workspace, at: 'api/' };
  },
  'a plain folder': () => {
    const workspace = scratch();
    project(workspace);
    return { workspace, at: '' };
  },
};

function host(workspace: string, ripgrep: boolean): PlannerSearchHost & { fallbackRegex: () => ReturnType<typeof probe> } {
  // On Windows find and grep are Git's, beside the research shell, as the adapters find them.
  const env = withPath(process.env, researchToolsPath(resolveResearchShell(), process.env.PATH));
  const run: PlannerSearchHost['run'] = (file, args, opts) =>
    runSearch(file, args, { ...opts, env: opts.env ?? env, signal: new AbortController().signal });
  const probe = () => run('grep', GREP_PCRE_PROBE_ARGS, { cwd: workspace, timeout: 5_000 }).then((r) => grepRegexFromProbe(r.code));
  return { workspace, env, ripgrep, run, fallbackRegex: probe };
}

const lines = (output: string) => output.split('\n').map((row) => row.replace(/\\/g, '/')).sort();

const ENGINES = [
  ...(haveRg ? [['ripgrep', true] as const] : []),
  ['grep and find', false] as const,
];

describe.each(ENGINES)('the planner searching with %s', (_, rg) => {
  // Without rg nothing reads the .gitignore of a folder that is no git checkout.
  const layouts = Object.keys(LAYOUTS).filter((name) => rg || name !== 'a plain folder');

  describe.each(layouts)('in %s', (layout) => {
    function planner() {
      const { workspace, at } = LAYOUTS[layout]();
      const h = host(workspace, rg);
      return {
        at,
        glob: (pattern: string, dir = '') => plannerGlob(h, pattern, path.join(workspace, dir), 200),
        grep: (opts: GrepOptions = {}, dir = '') => plannerGrep(h, 'needle', path.join(workspace, dir), { outputMode: 'content', ...opts }),
      };
    }

    // find leaves out everything under `.ordewell`, a task's own worktree with it: an older fault, not about .gitignore.
    it.skipIf(!rg && layout === 'a task worktree')('lists what .gitignore does not hide, and nothing it does', async () => {
      const p = planner();
      expect(lines((await p.glob('**/*.ts')).output)).toEqual([`${p.at}src/a.ts`, `${p.at}src/app/[id]/page.ts`]);
      expect((await p.glob('**/*.env')).output).toBe('No files matched.');
      expect((await p.glob('k.env')).output).toBe('No files matched.');
    });

    it('matches lines of what .gitignore does not hide, whatever include it is given', async () => {
      const p = planner();
      const both = [`${p.at}src/a.ts`, `${p.at}src/app/[id]/page.ts`];
      for (const include of [undefined, '*.ts', `${p.at}src/**/*.ts`]) {
        expect(lines((await p.grep({ include, outputMode: 'files' })).output)).toEqual(both);
      }
      expect(lines((await p.grep({ include: '*.ts' })).output)).toEqual(both.map((file) => `${file}:1:needle`));
      // A model may send an empty include or pattern: it is none.
      expect(lines((await p.grep({ include: '', outputMode: 'files' })).output)).toEqual(both);
      // find takes an empty name for a name, which it was before too.
      if (rg) expect(lines((await p.glob('')).output)).toEqual(both);
      expect((await p.grep({ include: '*.env' })).output).toBe('No matches found.');
      expect((await p.grep({ include: `${p.at}src/*.env` })).output).toBe('No matches found.');
    });
  });

  it('keeps the context lines of the files an include with folders takes, and no others', async () => {
    const workspace = scratch();
    put(workspace, 'src/a-1-b.ts', 'one\nneedle\nthree\n');
    put(workspace, 'src/c.ts', 'needle\nx\ny\nz\nneedle\n');
    put(workspace, 'other/d.ts', 'before\nneedle\n');
    git(workspace, 'init', '-q');
    const result = await plannerGrep(host(workspace, rg), 'needle', workspace, { include: 'src/*.ts', contextBefore: 1, contextAfter: 1, outputMode: 'content' });
    const blocks = result.output.replace(/\\/g, '/').split('\n--\n').sort();
    expect(blocks).toEqual([
      'src/a-1-b.ts-1-one\nsrc/a-1-b.ts:2:needle\nsrc/a-1-b.ts-3-three',
      'src/c.ts-4-z\nsrc/c.ts:5:needle',
      'src/c.ts:1:needle\nsrc/c.ts-2-x',
    ]);
    const counted = await plannerGrep(host(workspace, rg), 'needle', workspace, { include: 'src/c*', outputMode: 'count' });
    // grep lists a file without a match with a count of 0, as it did before.
    expect(lines(counted.output)).toContain('src/c.ts:2');
    expect(counted.output).not.toContain('other');
  });

  it('shows no dot file or dot folder it did not show before', async () => {
    const workspace = scratch();
    put(workspace, 'a.ts');
    put(workspace, '.dot.ts');
    put(workspace, '.github/ci.yml');
    git(workspace, 'init', '-q');
    const h = host(workspace, rg);
    const glob = async (pattern: string) => lines((await plannerGlob(h, pattern, workspace, 200)).output);
    // As rg's --glob had it: a file the glob names by its ending, but no dot folder unless the glob takes any name.
    expect(await glob('**/*.ts')).toEqual(['.dot.ts', 'a.ts']);
    if (!rg) return;
    expect(await glob('**/*.yml')).toEqual(['No files matched.']);
    expect(await glob('**/*')).toEqual(['.dot.ts', '.github/ci.yml', 'a.ts']);
    expect(lines((await plannerGrep(h, 'needle', workspace, { outputMode: 'files' })).output)).toEqual(['a.ts']);
    expect(lines((await plannerGrep(h, 'needle', workspace, { include: '*.ts', outputMode: 'files' })).output)).toEqual(['.dot.ts', 'a.ts']);
  });

  it('searches an ignored file that is named by its path', async () => {
    const workspace = scratch();
    project(workspace);
    git(workspace, 'init', '-q');
    const result = await plannerGrep(host(workspace, rg), 'needle', path.join(workspace, 'src', 'k.env'), { outputMode: 'content' });
    // grep -r names the file it was given, rg does not.
    expect(result.output).toMatch(/^(k\.env:)?1:needle$/);
  });
});
