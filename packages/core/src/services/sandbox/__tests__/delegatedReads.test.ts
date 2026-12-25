import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { delegatedReads } from '../delegatedReads';

/** What a child plan's sealed runs read of the user's checkout, and what a repository cannot add to it. */
describe('the reads of a child plan beyond its worktree', () => {
  let base: string;
  let checkout: string;
  let codeRoot: string;
  const dir = (...parts: string[]) => { mkdirSync(join(...parts), { recursive: true }); return join(...parts); };
  const link = (target: string, at: string) => symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');
  const reads = (repos: string[] = ['.']) => delegatedReads(codeRoot, { stateRoot: checkout, repos: () => repos });

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'ordewell-delegated-reads-')));
    checkout = dir(base, 'checkout');
    codeRoot = dir(checkout, '.ordewell', 'worktrees', 'run', '1-part');
    dir(checkout, '.git');
  });

  afterEach(() => rmSync(base, { recursive: true, force: true }));

  it("names the repository's git directory and its installs, a workspace package's included", () => {
    writeFileSync(join(checkout, 'package.json'), '{"workspaces":["packages/*"]}');
    for (const at of ['node_modules', 'packages/a/node_modules', '.venv', 'vendor']) dir(checkout, at);
    writeFileSync(join(checkout, '.env'), 'TOKEN=x\n');
    expect(reads()).toEqual({
      git: [join(checkout, '.git')],
      installs: [join(checkout, 'node_modules'), join(checkout, 'packages', 'a', 'node_modules'), join(checkout, '.venv'), join(checkout, 'vendor')],
    });
  });

  it("names each repository of a group, and the install at the group's root", () => {
    for (const at of ['node_modules', 'api/.git', 'api/node_modules', 'web/.git', 'other/.git']) dir(checkout, at);
    expect(reads(['api', 'web'])).toEqual({
      git: [join(checkout, 'api', '.git'), join(checkout, 'web', '.git')],
      installs: [join(checkout, 'node_modules'), join(checkout, 'api', 'node_modules')],
    });
  });

  it('leaves out a folder the repository tracks, which the worktree has of its own', () => {
    dir(checkout, 'vendor');
    dir(codeRoot, 'vendor');
    expect(reads().installs).toEqual([]);
  });

  it('follows no link, whether the folder is one or a folder above it is', () => {
    const outside = dir(base, 'outside');
    for (const at of ['node_modules', '.git', 'pkg/node_modules']) dir(outside, at);
    writeFileSync(join(checkout, 'package.json'), '{"workspaces":["linked"]}');
    link(join(outside, 'node_modules'), join(checkout, 'node_modules'));
    link(outside, join(checkout, 'vendor'));
    link(join(outside, 'pkg'), join(checkout, 'linked'));
    link(outside, join(checkout, 'repo'));
    expect(reads(['repo'])).toEqual({ git: [], installs: [] });
  });

  it("names nothing under .ordewell, nor outside the checkout, whatever a manifest's globs say", () => {
    dir(checkout, '.ordewell', 'sessions', 'node_modules');
    dir(base, 'sibling', 'node_modules');
    writeFileSync(join(checkout, 'package.json'), '{"workspaces":[".ordewell/sessions",".ORDEWELL/sessions","../sibling","packages/../../sibling"]}');
    expect(reads(['.', '.ordewell/worktrees/run/1-part', '../sibling'])).toEqual({ git: [join(checkout, '.git')], installs: [] });
  });

  it("takes no word of a .git file for where the git directory is", () => {
    rmSync(join(checkout, '.git'), { recursive: true });
    writeFileSync(join(checkout, '.git'), `gitdir: ${dir(base, 'elsewhere')}\n`);
    expect(reads().git).toEqual([]);
  });

  it('names nothing once the checkout is gone', () => {
    expect(delegatedReads(codeRoot, { stateRoot: join(base, 'gone'), repos: () => ['.'] })).toEqual({ git: [], installs: [] });
  });
});
