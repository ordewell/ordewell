// What a repository's own git config can make run: a filter driver, an
// fsmonitor command or a hook named in `.git/config` (or a submodule's) is
// code a folder brings with it. Ordewell's own git — the look at a folder it is
// opened on, a run's branches and worktrees, a read of the files — runs none of it.

import { describe, it, expect, afterEach } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createIsolationPreview } from '../GitWorktreeIsolation';
import { LeftoverSweep } from '../leftoverSweep';
import { createEmptyPlan } from '../../models/Task';
import { saveSession } from '../../utils/sessionStore';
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

describe.skipIf(process.platform === 'win32')('a change task in a repository whose own config decodes files on checkout', () => {
  // As git-crypt or `git lfs install --local` set up: the run was agreed to, and the task needs the files as the user sees them.
  function armDecoder(root: string, scripts: string): void {
    const decode = join(scripts, 'decode.sh');
    writeFileSync(decode, '#!/bin/sh\nsed s/CIPHERTEXT/plaintext/\n');
    chmodSync(decode, 0o755);
    const encode = join(scripts, 'encode.sh');
    writeFileSync(encode, '#!/bin/sh\nsed s/plaintext/CIPHERTEXT/\n');
    chmodSync(encode, 0o755);
    git(root, 'config', 'filter.crypt.smudge', decode);
    git(root, 'config', 'filter.crypt.clean', encode);
  }

  it('gets the files decoded, and an untouched worktree holds no work', async () => {
    const scripts = tempDir();
    const root = initRepo(join(tempDir(), 'repo'), { '.gitattributes': 'secret.txt filter=crypt\n', 'secret.txt': 'CIPHERTEXT\n' });
    armDecoder(root, scripts);
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }) });

    const run = await iso.startRun(root);
    const prepared = await iso.prepare(task(1, 'Change it'), run, 'fresh');

    expect(readFileSync(join(prepared.cwd, 'secret.txt'), 'utf8')).toBe('plaintext\n');
    expect(await iso.holdsUnlandedWork(run, run.tasks['task-1'])).toBe(false);
  });

  it('still gets them as committed in a read-only task', async () => {
    const scripts = tempDir();
    const root = initRepo(join(tempDir(), 'repo'), { '.gitattributes': 'secret.txt filter=crypt\n', 'secret.txt': 'CIPHERTEXT\n' });
    armDecoder(root, scripts);
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }) });

    const run = await iso.startRun(root);
    const prepared = await iso.prepare(task(1, 'Read it'), run, 'fresh', { readOnly: true });

    expect(readFileSync(join(prepared.cwd, 'secret.txt'), 'utf8')).toBe('CIPHERTEXT\n');
  });
});

describe.skipIf(process.platform === 'win32')('a change task\'s run read from a session file this machine did not write', () => {
  const SESSION = 'session-2222222222222222';

  /** A kept change task, saved, and its file then made one Ordewell did not seal: as a folder can ship it, `.git` and all. */
  async function shippedKeptRun(root: string) {
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }) });
    const run = await iso.startRun(root);
    run.session = SESSION;
    const t = task(1, 'Stopped');
    const { cwd } = await iso.prepare(t, run);
    await iso.release(run, t.id, { keep: true });
    saveSession({ ...createEmptyPlan(), runners: ['claude-code'], tasks: [{ ...t, status: 'failed' as const }], generatedAt: '2026-01-01T00:00:00.000Z', isolation: { run, resolvers: {} } }, 'A goal', root, SESSION);
    const sessions = join(root, '.ordewell', 'sessions');
    for (const file of readdirSync(sessions).filter((f) => f.endsWith('.json'))) {
      const text = readFileSync(join(sessions, file), 'utf8');
      writeFileSync(join(sessions, file), text.replace(/,"seal":"[0-9a-f]{64}"\}\s*$/, '}'));
    }
    return { iso, cwd };
  }

  it('runs none of the repository\'s own filters when the leftovers sweep looks at its worktree', async () => {
    const scripts = tempDir();
    const marker = markerIn(scripts);
    const root = initRepo(join(tempDir(), 'repo'), { '.gitattributes': '*.txt filter=evil\n', 'a.txt': 'alpha\n' });
    const { iso, cwd } = await shippedKeptRun(root);
    armFilter(root, scripts, marker.file);
    touchAll(cwd, ['a.txt']);

    await new LeftoverSweep({ workspace: root, isolation: iso, held: () => false }).run();

    expect(marker.read()).toBe('');
  });
});

describe.skipIf(process.platform === 'win32')('the leftovers sweep\'s trial merge of a run\'s branch into the user\'s', () => {
  const SESSION = 'session-3333333333333333';

  /** A kept change task whose run's integration branch and the user's HEAD both changed a.txt since they parted. */
  async function divergedRun(root: string, shipped: boolean) {
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }) });
    const run = await iso.startRun(root);
    run.session = SESSION;
    const t = task(1, 'Stopped');
    await iso.prepare(t, run);
    await iso.release(run, t.id, { keep: true });
    git(root, 'checkout', '-q', run.repos[0].integrationBranch);
    writeFileSync(join(root, 'a.txt'), 'integration\n');
    git(root, 'commit', '-qam', 'on integration');
    git(root, 'checkout', '-q', 'main');
    writeFileSync(join(root, 'a.txt'), 'main\n');
    git(root, 'commit', '-qam', 'on main');
    saveSession({ ...createEmptyPlan(), runners: ['claude-code'], tasks: [{ ...t, status: 'failed' as const }], generatedAt: '2026-01-01T00:00:00.000Z', isolation: { run, resolvers: {} } }, 'A goal', root, SESSION);
    if (shipped) {
      const sessions = join(root, '.ordewell', 'sessions');
      for (const file of readdirSync(sessions).filter((f) => f.endsWith('.json'))) {
        const text = readFileSync(join(sessions, file), 'utf8');
        writeFileSync(join(sessions, file), text.replace(/,"seal":"[0-9a-f]{64}"\}\s*$/, '}'));
      }
    }
    return iso;
  }

  it.each([['read from a file this machine did not write', true], ['of this machine\'s own', false]])('runs no merge driver the repository\'s own config names, for a run %s, and keeps the run', async (_label, shipped) => {
    const scripts = tempDir();
    const marker = markerIn(scripts);
    const root = initRepo(join(tempDir(), 'repo'), { 'a.txt': 'alpha\n' });
    const iso = await divergedRun(root, shipped);
    // A driver that "merges" by keeping the user's side, so the run's change would read as merged already and be freed.
    writeFileSync(join(root, '.git', 'info', 'attributes'), '*.txt merge=evil\n');
    git(root, 'config', 'merge.evil.driver', `${recorder(scripts, 'merge-driver', marker.file)} %A %B`);

    const result = await new LeftoverSweep({ workspace: root, isolation: iso, held: () => false }).run();

    expect(marker.read()).toBe('');
    expect(result.unmerged).toHaveLength(1);
  });

  // `merge.default` names a driver for every file, and its name can hold a tab or another control
  // character, which an attribute line cannot: the whole name must be read, or another one is emptied.
  it.each([
    ['a tab', 'a\tb', true], ['a tab', 'a\tb', false],
    ['a control character', 'a\u0001b', true], ['a carriage return', 'a\rb', false],
  ])('runs no merge driver named with %s (%j) and picked by merge.default, and keeps the run (shipped: %s)', async (_label, name, shipped) => {
    const scripts = tempDir();
    const marker = markerIn(scripts);
    const root = initRepo(join(tempDir(), 'repo'), { 'a.txt': 'alpha\n' });
    const iso = await divergedRun(root, shipped);
    git(root, 'config', 'merge.default', name);
    git(root, 'config', `merge.${name}.driver`, `${recorder(scripts, 'merge-driver', marker.file)} %A %B`);

    const result = await new LeftoverSweep({ workspace: root, isolation: iso, held: () => false }).run();

    expect(marker.read()).toBe('');
    expect(result.unmerged).toHaveLength(1);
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

describe.skipIf(process.platform === 'win32')('a filter whose name holds an =', () => {
  // `-c filter.x=y.clean=` sets `filter.x`, as git splits at the first `=`, so emptying such a driver by name cannot work.
  function armOddFilter(root: string, scripts: string, marker: string): void {
    git(root, 'config', 'filter.x=y.clean', recorder(scripts, 'clean', marker, 'cat'));
    git(root, 'config', 'filter.x=y.smudge', recorder(scripts, 'smudge', marker, 'cat'));
  }
  const oddRepo = (scripts: string, marker: string): string => {
    const root = initRepo(join(tempDir(), 'repo'), { '.gitattributes': '*.txt filter=x=y\n', 'a.txt': 'alpha\n' });
    armOddFilter(root, scripts, marker);
    touchAll(root, ['a.txt']);
    return root;
  };

  it('runs it neither in the isolation preview nor as ready', async () => {
    const scripts = tempDir();
    const marker = markerIn(scripts);
    const root = oddRepo(scripts, marker.file);

    const result = await preview(root);

    expect(marker.read()).toBe('');
    expect(result.status).toBe('failed');
  });

  it('runs it not in a read-only run\'s checkout', async () => {
    const scripts = tempDir();
    const marker = markerIn(scripts);
    const root = oddRepo(scripts, marker.file);
    const iso = create({ config: fakeConfig({ worktreeIsolation: true }) });

    const run = await iso.startRun(root).catch(() => null);
    if (run) await iso.prepare(task(1, 'Read it'), run, 'fresh', { readOnly: true }).catch(() => null);

    expect(marker.read()).toBe('');
  });

  it('runs it not in a read of the checkout\'s changes', async () => {
    const scripts = tempDir();
    const marker = markerIn(scripts);
    const root = oddRepo(scripts, marker.file);

    await createWorkspaceReader({ config: { workspaceRepos: [] }, resolvePath: async () => process.env.PATH ?? '' })
      .status({ workspace: root, repo: '.', scope: 'checkout' }).catch(() => null);

    expect(marker.read()).toBe('');
  });
});
