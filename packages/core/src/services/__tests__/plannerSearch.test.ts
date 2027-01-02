import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { plannerGlob, plannerGrep } from '../plannerSearch';
import { git, haveRg, plannerHost as host, put, scratch } from './searchKit';

/** One project's files: a source file and a route in brackets, beside an env file and build output that are ignored. */
function project(root: string): void {
  put(root, '.gitignore', '*.env\nout\\[1]/\n');
  put(root, 'src/a.ts');
  put(root, 'src/app/[id]/page.ts');
  put(root, 'src/k.env');
  put(root, 'out[1]/built.ts');
}

const lines = (output: string) => output.split('\n').sort();

const ENGINES = [
  ...(haveRg ? [['ripgrep', true] as const] : []),
  ['grep and find', false] as const,
];

describe.each(ENGINES)('the planner searching with %s', (_, rg) => {
  it('lists and matches what .gitignore does not hide, whatever glob or include it is given', async () => {
    const workspace = path.join(scratch(), 'proj [1]');
    project(workspace);
    git(workspace, 'init', '-q');
    const h = host(workspace, rg);
    const glob = async (pattern: string) => lines((await plannerGlob(h, pattern, workspace, 200)).output);
    const grep = async (include?: string) => lines((await plannerGrep(h, 'needle', workspace, { include, outputMode: 'files' })).output);
    const both = ['src/a.ts', 'src/app/[id]/page.ts'];

    expect(await glob('**/*.ts')).toEqual(both);
    for (const pattern of ['**/*.env', 'k.env']) expect(await glob(pattern)).toEqual(['No files matched.']);
    // A model may send an empty include or pattern: it is none.
    for (const include of [undefined, '', '*.ts', 'src/**/*.ts']) expect(await grep(include)).toEqual(both);
    // find takes an empty name for a name, which it was before too.
    if (rg) expect(await glob('')).toEqual(both);
    for (const include of ['*.env', 'src/*.env']) expect(await grep(include)).toEqual(['No matches found.']);
    const content = await plannerGrep(h, 'needle', workspace, { include: '*.ts', outputMode: 'content' });
    expect(lines(content.output)).toEqual(both.map((file) => `${file}:1:needle`));
  });

  it('keeps the context lines of the files an include with folders takes, and no others', async () => {
    const workspace = scratch();
    put(workspace, 'src/a-1-b.ts', 'one\nneedle\nthree\n');
    put(workspace, 'src/c.ts', 'needle\nx\ny\nz\nneedle\n');
    put(workspace, 'other/d.ts', 'before\nneedle\n');
    git(workspace, 'init', '-q');
    const result = await plannerGrep(host(workspace, rg), 'needle', workspace, { include: 'src/*.ts', contextBefore: 1, contextAfter: 1, outputMode: 'content' });
    const blocks = result.output.split('\n--\n').sort();
    expect(blocks).toEqual([
      'src/a-1-b.ts-1-one\nsrc/a-1-b.ts:2:needle\nsrc/a-1-b.ts-3-three',
      'src/c.ts-4-z\nsrc/c.ts:5:needle',
      'src/c.ts:1:needle\nsrc/c.ts-2-x',
    ]);
    const counted = await plannerGrep(host(workspace, rg), 'needle', workspace, { include: 'src/*', outputMode: 'count' });
    expect(lines(counted.output)).toEqual(['src/a-1-b.ts:1', 'src/c.ts:2']);
    // grep alone counts the files without a match too, which would fill find_symbol's answer.
    const one = await plannerGrep(host(workspace, rg), 'three', workspace, { outputMode: 'count' });
    expect(one.output).toBe('src/a-1-b.ts:1');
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

  it('keeps a plain folder\'s rules when it searches below it, and finds the files of a build folder it is pointed at', async () => {
    const workspace = scratch();
    project(workspace);
    put(workspace, 'dist/out.js');
    put(workspace, '.ordewell/.gitignore', '*\n');
    put(workspace, '.ordewell/sessions/s.json');
    const h = host(workspace, rg);
    const glob = async (dir: string) => lines((await plannerGlob(h, '**/*', path.join(workspace, dir), 200)).output);
    const grep = async (dir: string) => lines((await plannerGrep(h, 'needle', path.join(workspace, dir), { outputMode: 'files' })).output);
    for (const search of [glob, grep]) {
      expect(await search('src')).toEqual(['a.ts', 'app/[id]/page.ts']);
      expect(await search('dist')).toEqual(['out.js']);
      for (const dir of ['.ordewell', '.ordewell/sessions']) expect((await search(dir)).join()).toMatch(/^No .* (matched|found)\.$/);
    }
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
