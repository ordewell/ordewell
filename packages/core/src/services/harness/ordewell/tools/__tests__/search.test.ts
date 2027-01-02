import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { globMatcher } from '../../../../ripgrepArgs';
import { globTool } from '../glob';
import { grepTool } from '../grep';
import { runTool } from '../run';
import { ripgrepScope } from '../search';
import type { ToolContext } from '../types';
import { pathWithoutRg, scratch } from './helpers';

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

function put(root: string, file: string, content = 'x\n', age = 0): void {
  const abs = path.join(root, file);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content);
  if (age) utimesSync(abs, new Date(Date.now() - age), new Date(Date.now() - age));
}

function project() {
  const s = scratch();
  put(s.worktree, 'src/a.ts', 'const needle = 1;\nconst other = 2;\n', 3000);
  put(s.worktree, 'src/b.ts', 'export const NEEDLE = 3;\n', 2000);
  put(s.worktree, 'src/deep/c.md', 'needle in prose\n', 1000);
  put(s.worktree, 'node_modules/pkg/index.js', 'needle\n');
  put(s.worktree, 'ignored/secret.ts', 'needle\n');
  put(s.worktree, '.gitignore', 'ignored/\n');
  return s;
}

const withRg = (s: ReturnType<typeof scratch>): ToolContext => s.context;
const withoutRg = (s: ReturnType<typeof scratch>): ToolContext => ({ ...s.context, env: { ...process.env, PATH: pathWithoutRg(s.root) } });

const CRLF_FILE = 'const needle = 1;\r\nconst other = 2;\r\nneedle(\u2028);\r\n';
const CRLF_ROWS = 'src/crlf.ts:1: const needle = 1;\nsrc/crlf.ts:3: needle(\u2028);';
const CRLF_END_ROWS = 'src/crlf.ts:1: const needle = 1;\nsrc/crlf.ts:2: const other = 2;';

describe('globMatcher', () => {
  it('matches the shapes models write', () => {
    expect(globMatcher('**/*.ts')('src/a.ts')).toBe(true);
    expect(globMatcher('**/*.ts')('a.ts')).toBe(true);
    expect(globMatcher('*.ts')('src/deep/a.ts')).toBe(true);
    expect(globMatcher('src/*.ts')('src/deep/a.ts')).toBe(false);
    expect(globMatcher('src/**/*.{ts,md}')('src/deep/c.md')).toBe(true);
    expect(globMatcher('test_?.py')('x/test_1.py')).toBe(true);
    expect(globMatcher('a.ts')('bats')).toBe(false);
  });

  // A regex took seconds here: each `**/` was an optional group, and a path that misses tried every split.
  it('stays quick on repeated **/ against a path that misses', () => {
    const started = performance.now();
    expect(globMatcher('**/'.repeat(16) + 'x')('a/'.repeat(16) + 'y')).toBe(false);
    expect(globMatcher('**/'.repeat(5) + 'x')('a/'.repeat(100) + 'y')).toBe(false);
    expect(globMatcher('**/a/**/b/**/c/**/d')('a/b/c/d/'.repeat(200) + 'y')).toBe(false);
    expect(globMatcher('*a*a*a*a*b')('a'.repeat(1000))).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(globMatcher('**/'.repeat(16) + 'x')('a/'.repeat(16) + 'x')).toBe(true);
  });

  it('reads a brace with no partner as text', () => {
    expect(globMatcher('src/{a,b')('src/{a,b')).toBe(true);
    expect(globMatcher('src/{a,b')('src/a')).toBe(false);
    expect(globMatcher('src/a}')('src/a}')).toBe(true);
    expect(globMatcher('src/a,b')('src/a,b')).toBe(true);
    expect(globMatcher('src/{a,{b,c}')('src/{a,c')).toBe(true);
    expect(globMatcher('src/{a,{b,c}}')('src/c')).toBe(true);
  });

  it('reads a character after a backslash as itself', () => {
    expect(globMatcher('app/\\[id\\]/*.tsx')('app/[id]/page.tsx')).toBe(true);
    expect(globMatcher('app/\\[id\\]/*.tsx')('app/i/page.tsx')).toBe(false);
    expect(globMatcher('a\\{b\\}.ts')('a{b}.ts')).toBe(true);
    expect(globMatcher('\\*.ts')('*.ts')).toBe(true);
    expect(globMatcher('\\*.ts')('a.ts')).toBe(false);
    expect(globMatcher('{q\\,r,s}.ts')('q,r.ts')).toBe(true);
  });
});

describe('globMatcher with brackets', () => {
  it('reads them as a set and as text', () => {
    expect(['src/a.js', 'src/a.ts', 'src/a.cs'].filter(globMatcher('src/*.[jt]s'))).toEqual(['src/a.js', 'src/a.ts']);
    expect(['x1', 'x!', 'x/'].filter(globMatcher('x[!0-9]'))).toEqual(['x!']);
    for (const folder of ['[id]', '[user-id]', '[...slug]', '[[...slug]]']) expect(globMatcher(`app/${folder}/*.[jt]sx`)(`app/${folder}/page.tsx`)).toBe(true);
    expect(globMatcher('{[id],x}/a.ts')('[id]/a.ts')).toBe(true);
    expect(globMatcher('src/[a')('src/[a')).toBe(true);
  });
});

describe.skipIf(process.platform === 'win32')('grep and glob without ripgrep', () => {
  it('grep falls back to grep, with path:line: text rows', async () => {
    const s = project();
    const result = await runTool(grepTool, { pattern: 'needle', ignoreCase: true }, withoutRg(s));
    expect(result.isError).toBe(false);
    const rows = result.text.split('\n');
    expect(rows).toContain('src/a.ts:1: const needle = 1;');
    expect(rows).toContain('src/b.ts:1: export const NEEDLE = 3;');
    expect(result.text).not.toContain('node_modules');
    expect(result.details?.engine).toContain('grep');
  });

  it('grep filters by an anchored glob and a path', async () => {
    const s = project();
    const anchored = await runTool(grepTool, { pattern: 'needle', glob: 'src/*.ts' }, withoutRg(s));
    expect(anchored.text).toBe('src/a.ts:1: const needle = 1;');
    // `**/` may stand for no directory, as it does for rg.
    const globstar = await runTool(grepTool, { pattern: 'needle', glob: 'src/**/*.ts' }, withoutRg(s));
    expect(globstar.text).toBe('src/a.ts:1: const needle = 1;');
    const inPath = await runTool(grepTool, { pattern: 'needle', path: 'src/deep' }, withoutRg(s));
    expect(inPath.text).toBe('src/deep/c.md:1: needle in prose');
  });

  it('grep gives the same rows for a file with CRLF line ends', async () => {
    const s = scratch();
    put(s.worktree, 'src/crlf.ts', CRLF_FILE);
    expect((await runTool(grepTool, { pattern: 'needle' }, withoutRg(s))).text).toBe(CRLF_ROWS);
  });

  it('grep matches $ at the end of a CRLF line', async () => {
    const s = scratch();
    put(s.worktree, 'src/crlf.ts', CRLF_FILE);
    expect((await runTool(grepTool, { pattern: '= [0-9];$' }, withoutRg(s))).text).toBe(CRLF_END_ROWS);
  });

  it('grep reports no matches, and refuses a path outside the worktree', async () => {
    const s = project();
    expect((await runTool(grepTool, { pattern: 'zzzzqqq' }, withoutRg(s))).text).toBe('No matches found.');
    const outside = await runTool(grepTool, { pattern: 'x', path: '..' }, withoutRg(s));
    expect(outside.isError).toBe(true);
    expect(outside.text).toContain('outside the folders');
  });

  it('glob lists matching files newest first, skipping node_modules and gitignored files', async () => {
    const s = project();
    execFileSync('git', ['init', '-q'], { cwd: s.worktree });
    const result = await runTool(globTool, { pattern: '**/*.{ts,md}' }, withoutRg(s));
    expect(result.isError).toBe(false);
    expect(result.text.split('\n')).toEqual(['src/deep/c.md', 'src/b.ts', 'src/a.ts']);
  });

  it('glob runs no fsmonitor command the checkout\'s own git config names', async () => {
    const s = project();
    execFileSync('git', ['init', '-q'], { cwd: s.worktree });
    execFileSync('git', ['add', '-A'], { cwd: s.worktree });
    const marker = path.join(s.root, 'MARK');
    const monitor = path.join(s.root, 'fsmonitor.sh');
    writeFileSync(monitor, `#!/bin/sh\necho fsmonitor >> '${marker}'\nexit 1\n`, { mode: 0o755 });
    execFileSync('git', ['config', 'core.fsmonitor', monitor], { cwd: s.worktree });

    const result = await runTool(globTool, { pattern: '**/*.ts' }, withoutRg(s));

    expect(existsSync(marker)).toBe(false);
    expect(result.text.split('\n')).toEqual(['src/b.ts', 'src/a.ts']);
  });

  it('glob walks the directory when it is not a git checkout', async () => {
    const s = project();
    const result = await runTool(globTool, { pattern: 'src/**/*.ts' }, withoutRg(s));
    expect(result.text.split('\n')).toEqual(['src/b.ts', 'src/a.ts']);
    expect((await runTool(globTool, { pattern: '*.nothing' }, withoutRg(s))).text).toBe('No files matched.');
  });

  it('grep leaves out what git ignores, in the checkout and in a repository nested in it', async () => {
    const s = scratch();
    execFileSync('git', ['init', '-q'], { cwd: s.worktree });
    put(s.worktree, '.gitignore', '*.env\n*.key\nsecrets/\n');
    for (const file of ['src/a.ts', '.env', 'server.key', 'secrets/token.txt']) put(s.worktree, file, 'needle\n');
    const nested = path.join(s.worktree, 'nested');
    put(nested, '.gitignore', 'own/\n');
    put(nested, 'n.ts', 'needle\n');
    put(nested, 'own/o.ts', 'needle\n');
    execFileSync('git', ['init', '-q'], { cwd: nested });

    const grep = async (args: Record<string, unknown>) => (await runTool(grepTool, { pattern: 'needle', ...args }, withoutRg(s))).text.split('\n').sort();
    expect(await grep({})).toEqual(['nested/n.ts:1: needle', 'src/a.ts:1: needle']);
    expect(await grep({ glob: '**/.env' })).toEqual(['No matches found.']);
    expect(await grep({ glob: '*.key' })).toEqual(['No matches found.']);
    expect(await grep({ path: 'secrets' })).toEqual(['No matches found.']);
    // A file named outright is read, as rg does.
    expect(await grep({ path: '.env' })).toEqual(['.env:1: needle']);
  });
});

describe.skipIf(!haveRg)('grep and glob with ripgrep', () => {
  it('finds the files of a route folder named in brackets, as the fallback does, and sets still work', async () => {
    const s = scratch();
    for (const folder of ['[id]', '[user-id]', '[...slug]', '[[...slug]]']) put(s.worktree, `app/${folder}/page.tsx`, 'needle\n');
    put(s.worktree, 'pages/[id].tsx', 'needle\n');
    for (const context of process.platform === 'win32' ? [withRg(s)] : [withRg(s), withoutRg(s)]) {
      for (const folder of ['[id]', '[user-id]', '[...slug]', '[[...slug]]']) {
        expect((await runTool(globTool, { pattern: `app/${folder}/**/*.[jt]sx` }, context)).text).toBe(`app/${folder}/page.tsx`);
        expect((await runTool(grepTool, { pattern: 'needle', glob: `app/${folder}/*.tsx` }, context)).text).toBe(`app/${folder}/page.tsx:1: needle`);
      }
      expect((await runTool(grepTool, { pattern: 'needle', glob: '[id].tsx' }, context)).text).toBe('pages/[id].tsx:1: needle');
    }
  });

  it('takes brackets and braces escaped with a backslash, as the fallback does', async () => {
    const s = scratch();
    put(s.worktree, 'app/[id]/page.tsx', 'needle\n');
    put(s.worktree, 'app/i/page.tsx', 'needle\n');
    put(s.worktree, 'src/a{b}.ts', 'needle\n');
    for (const context of process.platform === 'win32' ? [withRg(s)] : [withRg(s), withoutRg(s)]) {
      for (const [glob, file] of [['app/\\[id\\]/page.tsx', 'app/[id]/page.tsx'], ['**/\\[id\\]/*', 'app/[id]/page.tsx'], ['src/a\\{b\\}.ts', 'src/a{b}.ts']]) {
        expect((await runTool(globTool, { pattern: glob }, context)).text, glob).toBe(file);
        expect((await runTool(grepTool, { pattern: 'needle', glob }, context)).text, glob).toBe(`${file}:1: needle`);
      }
    }
  });

  it('says why a glob cannot be read, never that nothing matched it', async () => {
    const s = project();
    for (const glob of ['src/a{', 'src/{a,b', 'src/{x/*.ts']) {
      for (const [tool, args] of [[globTool, { pattern: glob }], [grepTool, { pattern: 'needle', glob }]] as const) {
        const result = await runTool(tool, args, withRg(s));
        expect(result.isError, `${tool.name} ${glob}: ${result.text}`).toBe(true);
        expect(result.text, `${tool.name} ${glob}`).toContain('error parsing glob');
      }
    }
  });

  it('grep finds a match below a folder in the glob, however much the other files say', async () => {
    const s = scratch();
    put(s.worktree, 'src/deep/old.ts', 'needle\n', 60_000);
    const full = `needle ${'x'.repeat(1016)}\n`.repeat(1024);
    for (let i = 0; i < 34; i++) put(s.worktree, `other/big${i}.ts`, full);
    for (const context of process.platform === 'win32' ? [withRg(s)] : [withRg(s), withoutRg(s)]) {
      expect((await runTool(grepTool, { pattern: 'needle', glob: '**/deep/*.ts' }, context)).text).toBe('src/deep/old.ts:1: needle');
    }
  });

  it('keeps the arguments that leave folders out short enough for a Windows command line', () => {
    const s = scratch();
    for (let i = 0; i < 600; i++) mkdirSync(path.join(s.worktree, 'packages', `a-package-with-a-rather-long-name-${'x'.repeat(30)}-${i}`), { recursive: true });
    const { args } = ripgrepScope({ root: s.worktree, anchor: s.worktree }, s.worktree, 'packages/none/*.ts');
    expect(args.length).toBeGreaterThan(100);
    expect(args.join(' ').length).toBeLessThan(20_000);
  });

  it('searches the name of a file with a bracket that is never closed', async () => {
    const s = scratch();
    put(s.worktree, 'src/[a', 'needle\n');
    for (const context of process.platform === 'win32' ? [withRg(s)] : [withRg(s), withoutRg(s)]) {
      expect((await runTool(globTool, { pattern: 'src/[a' }, context)).text).toBe('src/[a');
      expect((await runTool(grepTool, { pattern: 'needle', glob: 'src/[a' }, context)).text).toBe('src/[a:1: needle');
    }
  });

  it('reads a glob that begins with ./ as one from the folder searched, as the fallback does', async () => {
    const s = project();
    put(s.worktree, 'top.ts', 'needle\n');
    for (const context of process.platform === 'win32' ? [withRg(s)] : [withRg(s), withoutRg(s)]) {
      expect((await runTool(globTool, { pattern: './src/**/*.ts' }, context)).text.split('\n').sort()).toEqual(['src/a.ts', 'src/b.ts']);
      expect((await runTool(globTool, { pattern: './*.ts' }, context)).text).toBe('top.ts');
      expect((await runTool(grepTool, { pattern: 'needle', glob: './src/*.ts' }, context)).text).toBe('src/a.ts:1: const needle = 1;');
    }
  });

  it('grep returns path:line: text rows, honouring .gitignore and skipping node_modules', async () => {
    expect(installed('rg'), 'rg is missing, and ORDEWELL_REQUIRE_TOOLS requires it').toBe(true);
    const s = project();
    const result = await runTool(grepTool, { pattern: 'needle', ignoreCase: true }, withRg(s));
    expect(result.isError).toBe(false);
    expect(result.text.split('\n').sort()).toEqual(['src/a.ts:1: const needle = 1;', 'src/b.ts:1: export const NEEDLE = 3;', 'src/deep/c.md:1: needle in prose']);
    expect(result.details?.engine).toBe('ripgrep');
  });

  it('grep names the file even when it is given one file, and takes an anchored glob', async () => {
    const s = project();
    expect((await runTool(grepTool, { pattern: 'other', path: 'src/a.ts' }, withRg(s))).text).toBe('src/a.ts:2: const other = 2;');
    expect((await runTool(grepTool, { pattern: 'needle', glob: 'src/*.ts' }, withRg(s))).text).toBe('src/a.ts:1: const needle = 1;');
  });

  it('grep gives the same rows for a file with CRLF line ends', async () => {
    const s = scratch();
    put(s.worktree, 'src/crlf.ts', CRLF_FILE);
    expect((await runTool(grepTool, { pattern: 'needle' }, withRg(s))).text).toBe(CRLF_ROWS);
  });

  it('grep matches $ at the end of a CRLF line, and still takes a pattern that names the \\r', async () => {
    const s = scratch();
    put(s.worktree, 'src/crlf.ts', CRLF_FILE);
    expect((await runTool(grepTool, { pattern: '= [0-9];$' }, withRg(s))).text).toBe(CRLF_END_ROWS);
    expect((await runTool(grepTool, { pattern: '= [0-9];\\r?$' }, withRg(s))).text).toBe(CRLF_END_ROWS);
  });

  it('grep reads a literal pattern literally', async () => {
    const s = project();
    put(s.worktree, 'lit.txt', 'a.b(c\n');
    expect((await runTool(grepTool, { pattern: 'a.b(c', literal: true }, withRg(s))).text).toBe('lit.txt:1: a.b(c');
  });

  it('glob sorts by modification time and honours .gitignore', async () => {
    const s = project();
    const result = await runTool(globTool, { pattern: '**/*.{ts,md}' }, withRg(s));
    expect(result.text.split('\n')).toEqual(['src/deep/c.md', 'src/b.ts', 'src/a.ts']);
  });
});
