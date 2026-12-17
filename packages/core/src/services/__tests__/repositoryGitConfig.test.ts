// What a repository's own git config can make run: a filter driver, an
// fsmonitor command or a hook named in `.git/config` (or a submodule's) is
// code a folder brings with it. Ordewell's own git — the look at a folder it is
// opened on, a run's branches and worktrees, a read of the files — runs none of it.

import { describe, it, expect, afterEach } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createIsolationPreview } from '../GitWorktreeIsolation';
import { resolveWorkspaceEnv } from '../workspaceEnv';
import { createWorkspaceReader } from '../workspaceReader';
import { ensureStateDirIgnored } from '../../utils/fsHelpers';
import { fakeConfig, removeDir } from '../../testing';
import { create, git, initRepo, realpath, task } from './gitWorktreeIsolationKit';

const temps: string[] = [];
function tempDir(): string {
  const dir = realpath(mkdtempSync(join(tmpdir(), 'ordewell-repo-config-')));
  temps.push(dir);
  return dir;
}
afterEach(async () => {
  for (const dir of temps.splice(0)) await removeDir(dir);
});

/** A file outside every repository that each armed command appends its name to. */
function markerIn(dir: string): { file: string; read: () => string } {
  const file = join(dir, 'MARK');
  return { file, read: () => (existsSync(file) ? readFileSync(file, 'utf8') : '') };
}

/** An executable script, kept beside the marker and outside the repository, that records `name`; a filter's passes its input through. */
function recorder(dir: string, name: string, marker: string, then = 'exit 0'): string {
  const script = join(dir, `${name}.sh`);
  writeFileSync(script, `#!/bin/sh\necho "${name}" >> '${marker}'\n${then}\n`);
  chmodSync(script, 0o755);
  return script;
}

/** Makes every named file look changed to git's stat check, as an extracted archive does. */
function touchAll(root: string, files: string[]): void {
  const later = new Date(Date.now() + 60_000);
  for (const file of files) utimesSync(join(root, file), later, later);
}

/** Arms a clean and a smudge filter for `*.txt` in the repository's own config, after its files are committed. */
function armFilter(root: string, scripts: string, marker: string): void {
  git(root, 'config', 'filter.evil.clean', recorder(scripts, 'clean', marker, 'cat'));
  git(root, 'config', 'filter.evil.smudge', recorder(scripts, 'smudge', marker, 'cat'));
}

/** An fsmonitor command in the repository's own config, which git runs on a look at the index. */
function armFsmonitor(root: string, scripts: string, marker: string): void {
  git(root, 'config', 'core.fsmonitor', recorder(scripts, 'fsmonitor', marker, 'exit 1'));
}

/** Hooks git fires on a ref update and on a checkout. */
function armHooks(root: string, marker: string): void {
  for (const hook of ['reference-transaction', 'post-checkout']) {
    writeFileSync(join(root, '.git', 'hooks', hook), `#!/bin/sh\necho "hook ${hook}" >> '${marker}'\n`);
    chmodSync(join(root, '.git', 'hooks', hook), 0o755);
  }
}

const preview = (workspace: string) =>
  createIsolationPreview({ config: fakeConfig({ worktreeIsolation: true }), resolvePath: async () => process.env.PATH ?? '' }).preview(workspace);

describe.skipIf(process.platform === 'win32')('a folder opened in Ordewell', () => {
  it('runs no clean filter of its own config when the isolation preview reads it', async () => {
    const scripts = tempDir();
    const marker = markerIn(scripts);
    const root = initRepo(join(tempDir(), 'repo'), { '.gitattributes': '*.txt filter=evil\n', 'a.txt': 'alpha\n' });
    armFilter(root, scripts, marker.file);
    touchAll(root, ['a.txt']);

    const result = await preview(root);

    expect(marker.read()).toBe('');
    expect(result.status).toBe('ready');
  });

  it('still shows a tracked file changed in it as uncommitted', async () => {
    const scripts = tempDir();
    const marker = markerIn(scripts);
    const root = initRepo(join(tempDir(), 'repo'), { '.gitattributes': '*.txt filter=evil\n', 'a.txt': 'alpha\n' });
    armFilter(root, scripts, marker.file);
    writeFileSync(join(root, 'a.txt'), 'beta\n');

    const result = await preview(root);

    expect(marker.read()).toBe('');
    expect(result.status).toBe('dirty');
  });

  it('runs no fsmonitor command of its own config when the preview looks for repositories nested in it', async () => {
    const scripts = tempDir();
    const marker = markerIn(scripts);
    const root = initRepo(join(tempDir(), 'repo'));
    mkdirSync(join(root, 'vendor', 'lib', '.git'), { recursive: true });
    armFsmonitor(root, scripts, marker.file);

    await preview(root);

    expect(marker.read()).toBe('');
  });

  it('runs no fsmonitor command of its own config when its .ordewell/env is read', async () => {
    const scripts = tempDir();
    const marker = markerIn(scripts);
    const root = initRepo(join(tempDir(), 'repo'));
    mkdirSync(join(root, '.ordewell'), { recursive: true });
    writeFileSync(join(root, '.ordewell', 'env'), 'FOO=bar\n');
    armFsmonitor(root, scripts, marker.file);

    await resolveWorkspaceEnv(root, { baseEnv: { PATH: process.env.PATH, ORDEWELL_DIRENV: 'false' } });

    expect(marker.read()).toBe('');
  });

  it('runs no fsmonitor command of its own config when its .ordewell/.gitignore is brought up to date', async () => {
    const scripts = tempDir();
    const marker = markerIn(scripts);
    const root = initRepo(join(tempDir(), 'repo'));
    mkdirSync(join(root, '.ordewell'), { recursive: true });
    // What 0.14.11 wrote, which is only rewritten while git does not track it.
    writeFileSync(join(root, '.ordewell', '.gitignore'), '*\n!.gitignore\n!skills/\n!skills/**\n');
    armFsmonitor(root, scripts, marker.file);

    ensureStateDirIgnored(root);

    expect(marker.read()).toBe('');
    expect(readFileSync(join(root, '.ordewell', '.gitignore'), 'utf8')).toBe('*\n!skills/\n!skills/**\n');
  });
});

describe.skipIf(process.platform === 'win32')('a read-only run in a repository', () => {
  it('starts and gets its worktree, a checkout of the files as committed, running none of its hooks, filters or fsmonitor', async () => {
    const scripts = tempDir();
    const marker = markerIn(scripts);
    const root = initRepo(join(tempDir(), 'repo'), { '.gitattributes': '*.txt filter=evil\n', 'a.txt': 'alpha\n' });
    armFilter(root, scripts, marker.file);
    armFsmonitor(root, scripts, marker.file);
    armHooks(root, marker.file);
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }) });

    const run = await iso.startRun(root);
    const prepared = await iso.prepare(task(1, 'Read it'), run, 'fresh', { readOnly: true });

    expect(marker.read()).toBe('');
    expect(readFileSync(join(prepared.cwd, 'a.txt'), 'utf8')).toBe('alpha\n');
  });
});

describe.skipIf(process.platform === 'win32')('a read of a checkout with a submodule', () => {
  it('runs no filter the submodule\'s own config names', async () => {
    const scripts = tempDir();
    const marker = markerIn(scripts);
    const base = tempDir();
    const lib = initRepo(join(base, 'lib-origin'), { '.gitattributes': 'f.txt filter=evil\n', 'f.txt': 'one\n' });
    const top = initRepo(join(base, 'top'));
    git(top, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'lib');
    git(top, 'commit', '-q', '-m', 'add lib');
    const sub = join(top, 'lib');
    git(sub, 'config', 'filter.evil.clean', recorder(scripts, 'submodule-clean', marker.file, 'cat'));
    touchAll(sub, ['f.txt']);
    writeFileSync(join(top, 'README.md'), 'changed\n');

    const status = await createWorkspaceReader({ config: { workspaceRepos: [] }, resolvePath: async () => process.env.PATH ?? '' })
      .status({ workspace: top, repo: '.', scope: 'checkout' });

    expect(marker.read()).toBe('');
    expect(JSON.stringify(status)).toContain('README.md');
  });
});
