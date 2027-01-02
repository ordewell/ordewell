import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fakeConfig, patient, removeDir } from '../../../../../testing';
import { create, git, initRepo, realpath, task } from '../../../../__tests__/gitWorktreeIsolationKit';
import { ordewellTools, runTool } from '..';
import type { ToolContext } from '../types';
import { pathWithoutRg } from './helpers';

/*
 * The built-in runner's tools where its tasks really run: a worktree that
 * Ordewell's own isolation made under `.ordewell/worktrees/`, whose
 * `.ordewell/.gitignore` ignores everything below it. A scratch folder has no
 * such file above it, so it cannot show a search that the file empties.
 */

const hasRg = (() => {
  try { execFileSync('rg', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
})();
// CI's sandbox step names rg in ORDEWELL_REQUIRE_TOOLS: there a missing rg fails instead of skipping.
const rgRequired = (process.env.ORDEWELL_REQUIRE_TOOLS ?? '').split(/[\s,]+/).includes('rg');

const made: string[] = [];
afterEach(async () => {
  while (made.length) await removeDir(made.pop()!);
});

function tempDir(): string {
  const dir = realpath(mkdtempSync(path.join(tmpdir(), 'ordewell-tools-wt-')));
  made.push(dir);
  return dir;
}

function put(root: string, file: string, content = 'needle\n'): void {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), content);
}

const FILES = { '.gitignore': 'private/\n*.env\n', 'src/a.ts': 'needle\n', 'packages/p/b.ts': 'needle\n', '.github/ci.yml': 'needle\n' };
const TRACKED = ['.github/ci.yml', 'packages/p/b.ts', 'src/a.ts'];

/** What a person keeps out of git, by a folder's rule, by a file's from a subfolder's view, and by `info/exclude`. */
function putPrivate(root: string): void {
  put(root, 'private/key.ts');
  put(root, 'packages/p/local.env');
  put(root, 'excluded.ts');
}

function contextAt(worktree: string, more: Partial<ToolContext> = {}): ToolContext {
  return { worktree, outputDir: path.join(tempDir(), 'tool-output'), signal: new AbortController().signal, env: process.env, ...more };
}

/** One task's workspace, as a run over `root` prepares it. */
async function isolated(root: string): Promise<string> {
  const isolation = create({ config: fakeConfig({ worktreeIsolation: true }) });
  const { cwd } = await isolation.prepare(task(1, 'Search'), await isolation.startRun(root));
  const worktree = realpath(cwd);
  expect(path.relative(root, worktree).split(path.sep).slice(0, 2)).toEqual(['.ordewell', 'worktrees']);
  expect(readFileSync(path.join(root, '.ordewell', '.gitignore'), 'utf8')).toMatch(/^\*$/m);
  return worktree;
}

async function call(name: string, args: Record<string, unknown>, context: ToolContext) {
  const tool = ordewellTools.find((t) => t.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  const result = await runTool(tool, args, context);
  expect(result.isError, `${name}: ${result.text}`).toBe(false);
  return result;
}

/** The files glob lists and grep finds `needle` in below `dir`, which are to be the same ones. */
async function found(context: ToolContext, dir = '.'): Promise<string[]> {
  const listed = await call('glob', { pattern: '**/*', path: dir }, context);
  const matched = await call('grep', { pattern: 'needle', path: dir }, context);
  expect([listed.details?.engine, matched.details?.engine]).toEqual(['ripgrep', 'ripgrep']);
  const files = matched.text.split('\n').map((row) => row.replace(/:1: needle$/, '')).sort();
  expect(listed.text.split('\n').filter((file) => path.basename(file) !== '.gitignore').sort()).toEqual(files);
  return files;
}

describe('the built-in runner\'s tools in an isolated worktree', () => {
  it('every one of them works', async () => {
    const context = contextAt(await isolated(initRepo(tempDir(), FILES)));
    const used = new Set<string>();
    const use = (name: string, args: Record<string, unknown>) => { used.add(name); return call(name, args, context); };

    await use('write', { path: 'src/new.ts', content: 'export const fresh = 1;\n' });
    await use('edit', { path: 'src/new.ts', oldString: 'fresh = 1', newString: 'fresh = 2' });
    expect((await use('read', { path: 'src/new.ts' })).text).toContain('export const fresh = 2;');
    expect((await use('shell', { command: 'git status --porcelain' })).text).toContain('?? src/new.ts');
    expect((await use('glob', { pattern: 'src/*.ts' })).text.split('\n').sort()).toEqual(['src/a.ts', 'src/new.ts']);
    expect((await use('grep', { pattern: 'fresh' })).text).toBe('src/new.ts:1: export const fresh = 2;');

    expect([...used].sort()).toEqual(ordewellTools.map((tool) => tool.name).sort());
  }, patient(60_000));
});

describe.skipIf(!hasRg && !rgRequired)('glob and grep with ripgrep, by where they search', () => {
  it('has the ripgrep CI requires', () => {
    expect(hasRg, 'rg is missing, and ORDEWELL_REQUIRE_TOOLS requires it').toBe(true);
  });

  it('find a task worktree\'s files, from its root and from a subfolder, and none that git ignores', async () => {
    const root = initRepo(tempDir(), FILES);
    appendFileSync(path.join(root, '.git', 'info', 'exclude'), 'excluded.ts\n');
    const worktree = await isolated(root);
    putPrivate(worktree);
    const context = contextAt(worktree, { extraReadRoots: [root] });

    expect(await found(context)).toEqual(TRACKED);
    expect(await found(context, 'packages/p')).toEqual(['packages/p/b.ts']);
    expect((await call('grep', { pattern: 'needle', path: 'src/a.ts' }, context)).text).toBe('src/a.ts:1: needle');
    // The checkout it may read too keeps its other tasks' worktrees and its state out of a search.
    putPrivate(root);
    expect(await found(context, root)).toEqual(TRACKED.map((file) => path.join(root, file).split(path.sep).join('/')));
    expect((await call('grep', { pattern: '.', path: path.join(root, '.ordewell', 'worktrees') }, context)).text).toBe('No matches found.');
  }, patient(60_000));

  it('list no file git ignores for a glob that matches it, nor the worktree\'s .git', async () => {
    const worktree = await isolated(initRepo(tempDir(), { ...FILES, 'packages/p/shared.cfg': 'needle\n' }));
    putPrivate(worktree);
    put(worktree, 'src/fresh.ts');
    const context = contextAt(worktree);

    for (const glob of ['**/*.env', '*.env', 'packages/**/*.env', 'packages/p/local.env', 'private/**', 'private/*.ts', '**/key.ts', '.git', '**/.git']) {
      expect((await call('glob', { pattern: glob }, context)).text, glob).toBe('No files matched.');
      expect((await call('grep', { pattern: '.', glob }, context)).text, glob).toBe('No matches found.');
    }
    // What it may list, it lists, whichever way the glob names it.
    for (const [glob, files] of Object.entries({
      'src/*.ts': ['src/a.ts', 'src/fresh.ts'], '/src/a.ts': ['src/a.ts'], './src/{a,fresh}.ts': ['src/a.ts', 'src/fresh.ts'],
      '{src,packages}/**/*.{ts,cfg}': ['packages/p/b.ts', 'packages/p/shared.cfg', 'src/a.ts', 'src/fresh.ts'],
      '{src/a,packages/p/b}.ts': ['packages/p/b.ts', 'src/a.ts'], '[a-b].ts': ['packages/p/b.ts', 'src/a.ts'], '.github/**': ['.github/ci.yml'],
    })) {
      expect((await call('glob', { pattern: glob }, context)).text.split('\n').sort(), glob).toEqual(files);
      expect((await call('grep', { pattern: 'needle', glob }, context)).text.split('\n').sort(), glob).toEqual(files.map((file) => `${file}:1: needle`));
    }
    expect((await call('grep', { pattern: 'needle', glob: '!*.ts' }, context)).text.split('\n').sort()).toEqual(['.github/ci.yml:1: needle', 'packages/p/shared.cfg:1: needle']);
    expect((await call('grep', { pattern: 'needle', path: 'src/a.ts', glob: 'src/*.ts' }, context)).text).toBe('src/a.ts:1: needle');
  }, patient(60_000));

  it('find the files of each repository of a group\'s workspace, with each one\'s own rules', async () => {
    const root = tempDir();
    for (const repo of ['api', 'web']) {
      initRepo(path.join(root, repo), FILES);
      appendFileSync(path.join(root, repo, '.git', 'info', 'exclude'), 'excluded.ts\n');
    }
    const worktree = await isolated(root);
    for (const repo of ['api', 'web']) putPrivate(path.join(worktree, repo));
    put(worktree, 'made/by-task.ts');
    const context = contextAt(worktree);

    expect(await found(context)).toEqual([...TRACKED.map((file) => `api/${file}`), 'made/by-task.ts', ...TRACKED.map((file) => `web/${file}`)]);
    expect(await found(context, 'web/packages/p')).toEqual(['web/packages/p/b.ts']);
    expect(await found(context, 'made')).toEqual(['made/by-task.ts']);
  }, patient(60_000));

  it.skipIf(process.platform === 'win32')('leave out what each repository of a group\'s workspace ignores, without ripgrep too', async () => {
    const root = tempDir();
    for (const repo of ['api', 'web']) {
      initRepo(path.join(root, repo), FILES);
      appendFileSync(path.join(root, repo, '.git', 'info', 'exclude'), 'excluded.ts\n');
    }
    const worktree = await isolated(root);
    for (const repo of ['api', 'web']) putPrivate(path.join(worktree, repo));
    put(worktree, 'made/by-task.ts');
    const context = contextAt(worktree, { env: { ...process.env, PATH: pathWithoutRg(tempDir()) } });

    const files = [...TRACKED.map((file) => `api/${file}`), 'made/by-task.ts', ...TRACKED.map((file) => `web/${file}`)];
    const listed = await call('glob', { pattern: '**/*' }, context);
    expect(listed.details?.engine).toContain('ripgrep is not installed');
    expect(listed.text.split('\n').filter((file) => path.basename(file) !== '.gitignore').sort()).toEqual(files);
    expect((await call('grep', { pattern: 'needle' }, context)).text.split('\n').sort()).toEqual(files.map((file) => `${file}:1: needle`));
  }, patient(60_000));

  it('find the same in a checkout, in a worktree kept elsewhere and in a nested repository', async () => {
    const root = initRepo(path.join(tempDir(), 'repo'), FILES);
    appendFileSync(path.join(root, '.git', 'info', 'exclude'), 'excluded.ts\n');
    const elsewhere = path.join(path.dirname(root), 'elsewhere');
    git(root, 'worktree', 'add', '-q', elsewhere, '-b', 'elsewhere');
    for (const dir of [root, elsewhere]) {
      putPrivate(dir);
      expect(await found(contextAt(dir))).toEqual(TRACKED);
      expect(await found(contextAt(dir), 'packages/p')).toEqual(['packages/p/b.ts']);
    }
    // Git stops at a nested repository, so the rules above it do not reach in.
    initRepo(path.join(root, 'nested'), { '.gitignore': 'own/\n', 'n.env': 'needle\n', 'own/o.ts': 'needle\n' });
    expect(await found(contextAt(root), 'nested')).toEqual(['nested/n.env']);
  }, patient(60_000));

  it('keep honouring the .gitignore of a folder that is no git checkout, from a subfolder too', async () => {
    const root = tempDir();
    for (const [file, content] of Object.entries(FILES)) put(root, file, content);
    put(root, 'private/key.ts');
    put(root, 'packages/p/local.env');
    put(root, '.ordewell/.gitignore', '*\n');
    put(root, '.ordewell/sessions/s.json');
    const context = contextAt(root);

    expect(await found(context)).toEqual(TRACKED);
    expect(await found(context, 'packages/p')).toEqual(['packages/p/b.ts']);
    expect((await call('grep', { pattern: 'needle', path: '.ordewell/sessions' }, context)).text).toBe('No matches found.');
  });
});
