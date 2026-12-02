import { describe, it, expect } from 'vitest';
import { briefNamesPaths } from '../briefNames';

const brief = (prompt: string, title = '', description = '') => ({ title, description, prompt });
const named = (text: string, p: string, repoDir?: string) =>
  briefNamesPaths(brief(text), [p], repoDir === undefined ? undefined : { repoDir }).named.includes(p);

describe('briefNamesPaths', () => {
  it.each([
    ['Edit packages/core/src/a.ts to add x.', 'packages/core/src/a.ts', 'the full path, ending a sentence'],
    ['Edit `packages/core/src/a.ts`.', 'packages/core/src/a.ts', 'in backticks'],
    ['Edit "packages/core/src/a.ts"', 'packages/core/src/a.ts', 'in double quotes'],
    ["Edit 'packages/core/src/a.ts'", 'packages/core/src/a.ts', 'in single quotes'],
    ['See [the file](packages/core/src/a.ts)', 'packages/core/src/a.ts', 'a markdown link target'],
    ['Fix packages/core/src/a.ts:42 now', 'packages/core/src/a.ts', 'with a line number'],
    ['Fix packages/core/src/a.ts:42:7, then', 'packages/core/src/a.ts', 'with a line and column'],
    ['Edit ./packages/core/src/a.ts', 'packages/core/src/a.ts', 'with a leading ./'],
    ['Edit packages\\core\\src\\a.ts', 'packages/core/src/a.ts', 'with backslashes'],
    ['Edit packages//core/src/a.ts', 'packages/core/src/a.ts', 'with a doubled slash'],
    ['Edit packages/core/src/a.ts', './packages/core/src/a.ts', 'a path given with ./'],
    ['Edit packages/core/src/a.ts', 'packages\\core\\src\\a.ts', 'a path given with backslashes'],
    ['Change anything in packages/core/src', 'packages/core/src/deep/b.ts', 'a directory that contains it'],
    ['Change anything in packages/core/src/', 'packages/core/src/deep/b.ts', 'a directory with a trailing slash'],
    ['Change docs/ as needed', 'docs/guide.md', 'a one-segment directory with a trailing slash'],
    ['Change packages/core/**', 'packages/core/src/deep/b.ts', 'a /** glob'],
    ['Change packages/core/src/*', 'packages/core/src/b.ts', 'a /* glob, one level'],
    ['Edit ordewell/packages/core/src/a.ts', 'packages/core/src/a.ts', 'workspace-relative', 'ordewell'],
    ['Anything under ordewell/packages/', 'packages/core/src/a.ts', 'a workspace-relative directory', 'ordewell'],
    ['Edit ./README.md', 'README.md', 'a root file spelled with ./'],
    ['Edit ordewell/README.md', 'README.md', 'a root file, workspace-relative', 'ordewell'],
    ['Edit ordewell/README.md', 'ordewell/README.md', 'a workspace-relative path given as is'],
    ['Edit README.md', 'README.md', 'a bare root file name'],
    ['Add the docs server to .mcp.json.', '.mcp.json', 'a bare dotfile at the root, ending a sentence'],
    ['Write opencode.json with the model list.', 'opencode.json', 'a bare root config'],
    ['Bump the version in `package.json`', 'package.json', 'a bare root file in backticks'],
    ['Edit ./.mcp.json', '.mcp.json', 'a root dotfile spelled with ./'],
  ])('names it: %j names %s (%s)', (text, p, _why, repoDir?: string) => {
    expect(named(text, p, repoDir)).toBe(true);
  });

  it.each([
    ['Edit a.ts', 'packages/core/src/a.ts', 'a bare file name'],
    ['Add the docs server to .mcp.json.', 'packages/x/.mcp.json', 'a bare name, for a nested file of that name'],
    ['Edit README.md', 'docs/README.md', 'a bare root name, for a nested file'],
    ['Edit README.md', 'ordewell/README.md', 'a bare name, for a workspace-relative path'],
    ['Edit *.json', 'a.json', 'a bare glob'],
    ['Edit src/a.ts', 'packages/core/src/a.ts', 'a partial path'],
    ['Edit lib/packages/core/src/a.ts', 'packages/core/src/a.ts', 'a longer path that ends in it'],
    ['Edit packages/core/src/a.tsx', 'packages/core/src/a.ts', 'a longer extension'],
    ['Edit packages/core/src/a.ts.bak', 'packages/core/src/a.ts', 'a suffix'],
    ['Edit packages/core/src/a', 'packages/core/src/a.ts', 'a prefix of the name'],
    ['Edit packages/core/src/a.t', 'packages/core/src/a.ts', 'a truncated name'],
    ['Edit packages/core/srcx/a.ts', 'packages/core/src/a.ts', 'a sibling folder'],
    ['Anything in packages/core/sr', 'packages/core/src/a.ts', 'a folder prefix that is not a folder'],
    ['Anything in src', 'src/a.ts', 'a bare one-segment directory'],
    ['Change packages/core/src/*', 'packages/core/src/deep/b.ts', 'a /* glob two levels down'],
    ['Change packages/core/src/*.ts', 'packages/core/src/b.ts', 'other globs'],
    ['Change **/b.ts', 'packages/core/src/b.ts', 'a leading glob'],
    ['Edit packages/core/../core/src/a.ts', 'packages/core/src/a.ts', 'a path through ..'],
    ['Edit /abs/packages/core/src/a.ts', 'packages/core/src/a.ts', 'an absolute path ending in it'],
    ['Edit Packages/Core/src/a.ts', 'packages/core/src/a.ts', 'another case'],
    ['Edit other/packages/core/src/a.ts', 'packages/core/src/a.ts', 'another repo', 'ordewell'],
    ['Edit nothing at all', 'packages/core/src/a.ts', 'unrelated text'],
  ])('does not name it: %j and %s (%s)', (text, p, _why, repoDir?: string) => {
    expect(named(text, p, repoDir)).toBe(false);
  });

  it('reads the title, the description and the prompt', () => {
    const p = 'packages/core/src/a.ts';
    expect(briefNamesPaths({ title: `Fix ${p}`, description: '', prompt: '' }, [p]).named).toEqual([p]);
    expect(briefNamesPaths({ title: '', description: `Fix ${p}`, prompt: '' }, [p]).named).toEqual([p]);
  });

  it('does not join a path across two fields', () => {
    expect(briefNamesPaths({ title: 'packages/core/src/a', description: '.ts', prompt: '' }, ['packages/core/src/a.ts']).named).toEqual([]);
  });

  it('splits the paths it is given into named and unnamed, keeping their order and spelling', () => {
    const text = 'Edit packages/core/src/a.ts and everything in docs/guide/';
    const paths = ['docs/guide/x.md', 'packages/core/src/b.ts', './packages/core/src/a.ts', 'docs/other.md'];
    expect(briefNamesPaths(brief(text), paths)).toEqual({
      named: ['docs/guide/x.md', './packages/core/src/a.ts'],
      unnamed: ['packages/core/src/b.ts', 'docs/other.md'],
    });
  });

  it('names nothing from an empty brief or for no paths', () => {
    expect(briefNamesPaths(brief(''), ['a/b.ts'])).toEqual({ named: [], unnamed: ['a/b.ts'] });
    expect(briefNamesPaths(brief('Edit a/b.ts'), [])).toEqual({ named: [], unnamed: [] });
  });
});
