import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LandingBranchHeld } from '../../daemonContract';
import type { IsolationRun } from '../../interfaces/IWorktreeIsolation';
import { createTask, type LegacyPlanState } from '../../models/Task';
import { saveSession } from '../../utils/sessionStore';
import { createWorktreeIsolation } from '../GitWorktreeIsolation';
import type { LandingRun } from '../landingInterlock';
import { defaultExecFile, type GitExecFn } from '../gitExec';
import { createUserGit, type UserGitDeps } from '../userGitActions';
import { createWorkspaceReader } from '../workspaceReader';

/**
 * A person's git actions on their checkout (ADR-0062), against real
 * repositories and a bare remote on disk. Expected values come from git run
 * here, never from the service's own reads.
 */

const hasGit = (() => { try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX']) delete env[key];
  return env;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: cleanEnv(), encoding: 'utf8' });
}

function write(root: string, files: Record<string, string>): void {
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  }
}

function configure(root: string): void {
  git(root, 'config', 'user.name', 'Test');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'commit.gpgsign', 'false');
  // The person's own global hooks are theirs, not this test's.
  git(root, 'config', 'core.hooksPath', '.git/hooks');
}

function repo(root: string, files: Record<string, string>): void {
  fs.mkdirSync(root, { recursive: true });
  git(root, 'init', '-q', '-b', 'main');
  configure(root);
  write(root, files);
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'initial');
}

const head = (cwd: string) => git(cwd, 'rev-parse', 'HEAD').trim();
const porcelain = (cwd: string) => git(cwd, 'status', '--porcelain=v1', '--untracked-files=all').split('\n').filter(Boolean).sort();
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

describe.skipIf(!hasGit)('user git actions (ADR-0062)', () => {
  let tmp: string;
  let workspace: string;
  let runs: LandingRun[];
  let recorded: Array<{ held: LandingBranchHeld; text: string }>;

  const reader = createWorkspaceReader({ config: { workspaceRepos: [] } });
  const deps = (): UserGitDeps => ({
    reader,
    landingRuns: () => runs,
    record: (_workspace, held, text) => recorded.push({ held, text }),
  });
  const userGit = () => createUserGit(deps());
  const at = () => ({ workspace });

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-usergit-')));
    workspace = path.join(tmp, 'ws');
    repo(workspace, { 'a.txt': 'a\n', 'b.txt': 'b\n' });
    runs = [];
    recorded = [];
  });

  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  describe('save (G10)', () => {
    it('writes a file read at its hash, and answers the repository row', async () => {
      const answer = await userGit().save(at(), { path: 'a.txt', text: 'A\n', baseHash: sha256('a\n') });
      expect(fs.readFileSync(path.join(workspace, 'a.txt'), 'utf8')).toBe('A\n');
      expect(answer.repo).toMatchObject({ repo: '.', branch: 'main', head: head(workspace) });
    });

    it('creates a file that must not exist yet', async () => {
      await userGit().save(at(), { path: 'new/c.txt', text: 'c\n', baseHash: null });
      expect(fs.readFileSync(path.join(workspace, 'new/c.txt'), 'utf8')).toBe('c\n');
    });

    describe('with a UTF-8 byte-order mark', () => {
      const bom = '\uFEFF';
      const mark = [0xef, 0xbb, 0xbf];
      const bytes = () => fs.readFileSync(path.join(workspace, 'a.txt'));

      it('keeps the mark of the file it saves over, on every save', async () => {
        write(workspace, { 'a.txt': `${bom}a\n` });
        await userGit().save(at(), { path: 'a.txt', text: 'A\n', baseHash: sha256(`${bom}a\n`) });
        expect(bytes()).toEqual(Buffer.from([...mark, 0x41, 0x0a]));
        await userGit().save(at(), { path: 'a.txt', text: 'B\n', baseHash: sha256(`${bom}A\n`) });
        expect(bytes()).toEqual(Buffer.from([...mark, 0x42, 0x0a]));
      });

      it('writes one mark when the text carries it too', async () => {
        write(workspace, { 'a.txt': `${bom}a\n` });
        await userGit().save(at(), { path: 'a.txt', text: `${bom}A\n`, baseHash: sha256(`${bom}a\n`) });
        expect(bytes()).toEqual(Buffer.from([...mark, 0x41, 0x0a]));
      });

      it.each([['A\n'], [`${bom}A\n`]])('adds none to a file that had none, saving %j', async (text) => {
        await userGit().save(at(), { path: 'a.txt', text, baseHash: sha256('a\n') });
        expect(bytes()).toEqual(Buffer.from([0x41, 0x0a]));
      });
    });

    it('refuses a file changed since it was read as stale', async () => {
      write(workspace, { 'a.txt': 'changed elsewhere\n' });
      await expect(userGit().save(at(), { path: 'a.txt', text: 'A\n', baseHash: sha256('a\n') })).rejects.toMatchObject({ code: 'stale' });
      await expect(userGit().save(at(), { path: 'a.txt', text: 'A\n', baseHash: null })).rejects.toMatchObject({ code: 'stale' });
      expect(fs.readFileSync(path.join(workspace, 'a.txt'), 'utf8')).toBe('changed elsewhere\n');
    });

    it.each([['../outside.txt'], ['.git/config'], ['.ordewell/sessions/x.json']])('refuses %j as a read would', async (file) => {
      await expect(userGit().save(at(), { path: file, text: 'x', baseHash: null })).rejects.toMatchObject({ code: 'path_refused' });
    });

    it('refuses a write through a link that leaves the checkout', async () => {
      fs.mkdirSync(path.join(tmp, 'elsewhere'));
      fs.symlinkSync(path.join(tmp, 'elsewhere'), path.join(workspace, 'link'));
      await expect(userGit().save(at(), { path: 'link/x.txt', text: 'x', baseHash: null })).rejects.toMatchObject({ code: 'path_refused' });
      expect(fs.existsSync(path.join(tmp, 'elsewhere/x.txt'))).toBe(false);
    });
  });

  describe('stage and unstage', () => {
    it('stages and unstages whole files', async () => {
      write(workspace, { 'a.txt': 'A\n', 'c.txt': 'c\n' });
      await userGit().stage(at(), { paths: ['a.txt', 'c.txt'] });
      expect(porcelain(workspace)).toEqual(['A  c.txt', 'M  a.txt']);
      await userGit().unstage(at(), { paths: ['a.txt', 'c.txt'] });
      expect(porcelain(workspace)).toEqual([' M a.txt', '?? c.txt']);
    });

    // Bug: only the new name was unstaged, so the next commit deleted the old one and had no file in its place.
    it('unstages both names of a rename', async () => {
      git(workspace, 'mv', 'b.txt', 'moved.txt');
      await userGit().unstage(at(), { paths: ['moved.txt'] });
      expect(porcelain(workspace)).toEqual([' D b.txt', '?? moved.txt']);
    });

    // Bug: the old name reached the actions cut short, and git refused to stage a file it does not know.
    it('stages, and discards, every unstaged change with a rename marked with `git add -N` among them', async () => {
      const rename = async () => {
        fs.renameSync(path.join(workspace, 'b.txt'), path.join(workspace, 'moved.txt'));
        git(workspace, 'add', '-N', 'moved.txt');
        return (await reader.status(at())).unstaged.map((change) => change.path);
      };
      await userGit().stage(at(), { paths: await rename() });
      expect(porcelain(workspace)).toEqual(['R  b.txt -> moved.txt']);
      git(workspace, 'reset', '-q', '--hard');
      const files = await rename();
      await userGit().discard(at(), { paths: files, confirm: { files } });
      expect(porcelain(workspace)).toEqual([]);
      expect(fs.readFileSync(path.join(workspace, 'b.txt'), 'utf8')).toBe('b\n');
    });

    it('stages and unstages one hunk of a file', async () => {
      const lines = Array.from({ length: 20 }, (_, i) => `line ${i}`);
      write(workspace, { 'long.txt': `${lines.join('\n')}\n` });
      git(workspace, 'add', 'long.txt');
      git(workspace, 'commit', '-q', '-m', 'long');
      const edited = [...lines];
      edited[1] = 'FIRST';
      edited[18] = 'LAST';
      write(workspace, { 'long.txt': `${edited.join('\n')}\n` });
      const full = git(workspace, 'diff', '-U1', '--', 'long.txt');
      // The first hunk alone: the header and everything up to the second hunk's.
      const first = full.indexOf('\n@@ ');
      const firstHunk = full.slice(0, full.indexOf('\n@@ ', first + 1) + 1);
      await userGit().stage(at(), { hunks: firstHunk });
      expect(git(workspace, 'diff', '--cached', '-U0', '--', 'long.txt')).toContain('+FIRST');
      expect(git(workspace, 'diff', '--cached', '-U0', '--', 'long.txt')).not.toContain('+LAST');
      const staged = git(workspace, 'diff', '--cached', '-U1', '--', 'long.txt');
      await userGit().unstage(at(), { hunks: staged });
      expect(git(workspace, 'diff', '--cached')).toBe('');
      expect(git(workspace, 'diff', '-U0')).toContain('+LAST');
    });

    it('stages the hunk the reader shows, whatever the user\'s diff settings', async () => {
      write(workspace, { 'src/a.txt': 'a\n' });
      git(workspace, 'add', '-A');
      git(workspace, 'commit', '-q', '-m', 'src');
      write(workspace, { 'src/a.txt': 'A\n' });
      git(workspace, 'config', 'diff.noprefix', 'true');
      git(workspace, 'config', 'color.diff', 'always');
      const { patch } = await reader.diff(at(), { kind: 'unstaged', path: 'src/a.txt' });
      expect(patch).toContain('--- a/src/a.txt\n+++ b/src/a.txt\n@@ -1 +1 @@\n-a\n+A\n');
      await userGit().stage(at(), { hunks: patch });
      expect(git(workspace, 'show', ':src/a.txt')).toBe('A\n');
    });

    it.each([
      ['diff.context', '0'],
      ['diff.suppressBlankEmpty', 'true'],
    ])('reads, stages, unstages and discards one hunk the same with %s set', async (key, value) => {
      const before = '1\n\n3\n4\n5\n6\n7\n';
      const after = '1\n\n3\nFOUR\n5\n6\n7\n';
      git(workspace, 'config', 'core.autocrlf', 'false');
      write(workspace, { 'a.txt': before });
      git(workspace, 'commit', '-q', '-a', '-m', 'seven');
      write(workspace, { 'a.txt': after });
      git(workspace, 'config', key, value);
      const { patch } = await reader.diff(at(), { kind: 'unstaged', path: 'a.txt' });
      // Desktop draws a hunk from the lines that carry a mark, the blank one too.
      expect(patch).toContain('@@ -1,7 +1,7 @@\n 1\n \n 3\n-4\n+FOUR\n 5\n 6\n 7\n');

      await userGit().stage(at(), { hunks: patch });
      expect(git(workspace, 'show', ':a.txt')).toBe(after);
      await userGit().unstage(at(), { hunks: (await reader.diff(at(), { kind: 'staged', path: 'a.txt' })).patch });
      expect(git(workspace, 'show', ':a.txt')).toBe(before);
      await userGit().discard(at(), { hunks: patch, confirm: { files: ['a.txt'] } });
      expect(fs.readFileSync(path.join(workspace, 'a.txt'), 'utf8')).toBe(before);
    });

    it.each(['fix', 'error'])('stages and discards trailing blanks as shown with apply.whitespace=%s', async (policy) => {
      git(workspace, 'config', 'core.autocrlf', 'false');
      git(workspace, 'config', 'apply.whitespace', policy);
      write(workspace, { 'a.txt': 'a  \n' });
      await userGit().stage(at(), { hunks: (await reader.diff(at(), { kind: 'unstaged', path: 'a.txt' })).patch });
      expect(git(workspace, 'show', ':a.txt')).toBe('a  \n');

      git(workspace, 'commit', '-q', '-m', 'blanks');
      write(workspace, { 'a.txt': 'a\n' });
      await userGit().discard(at(), { hunks: (await reader.diff(at(), { kind: 'unstaged', path: 'a.txt' })).patch, confirm: { files: ['a.txt'] } });
      expect(fs.readFileSync(path.join(workspace, 'a.txt'), 'utf8')).toBe('a  \n');
    });

    it('refuses a hunk naming a path a person may not touch', async () => {
      const patch = 'diff --git a/.git/config b/.git/config\n--- a/.git/config\n+++ b/.git/config\n@@ -1 +1 @@\n-x\n+y\n';
      await expect(userGit().stage(at(), { hunks: patch })).rejects.toMatchObject({ code: 'path_refused' });
    });
  });

  describe('commit and amend (G3, G4)', () => {
    it('commits what is staged with the message', async () => {
      write(workspace, { 'a.txt': 'A\n' });
      git(workspace, 'add', 'a.txt');
      const answer = await userGit().commit(at(), { message: 'Change a' });
      expect(git(workspace, 'log', '-1', '--format=%s').trim()).toBe('Change a');
      expect(answer.repo.head).toBe(head(workspace));
    });

    it('answers git_failed with git\'s own text when nothing is staged', async () => {
      await expect(userGit().commit(at(), { message: 'Nothing' })).rejects.toMatchObject({ code: 'git_failed', message: expect.stringMatching(/nothing (added )?to commit/) });
    });

    it('runs the person\'s own commit hooks', async () => {
      const hook = path.join(workspace, '.git/hooks/commit-msg');
      fs.writeFileSync(hook, '#!/bin/sh\necho "hook says no" >&2\nexit 1\n', { mode: 0o755 });
      write(workspace, { 'a.txt': 'A\n' });
      git(workspace, 'add', 'a.txt');
      await expect(userGit().commit(at(), { message: 'Change a' })).rejects.toMatchObject({ code: 'git_failed', message: expect.stringContaining('hook says no') });
    });

    it('amends the unpushed commit it was shown', async () => {
      const shown = head(workspace);
      write(workspace, { 'a.txt': 'A\n' });
      git(workspace, 'add', 'a.txt');
      await userGit().commit(at(), { message: 'Amended', amend: true, confirm: { head: shown } });
      expect(git(workspace, 'rev-list', '--count', 'HEAD').trim()).toBe('1');
      expect(git(workspace, 'log', '-1', '--format=%s').trim()).toBe('Amended');
    });

    it('refuses an amend of a commit other than the one shown as confirm_stale', async () => {
      const shown = head(workspace);
      write(workspace, { 'a.txt': 'A\n' });
      git(workspace, 'commit', '-q', '-am', 'moved on');
      await expect(userGit().commit(at(), { message: 'x', amend: true, confirm: { head: shown } }))
        .rejects.toMatchObject({ code: 'confirm_stale', detail: { difference: { field: 'head', shown, now: head(workspace) } } });
    });

    it('refuses an amend with no confirmation', async () => {
      await expect(userGit().commit(at(), { message: 'x', amend: true })).rejects.toMatchObject({ code: 'confirm_stale' });
    });

    it('refuses an amend of a pushed commit', async () => {
      const remote = path.join(tmp, 'remote.git');
      git(tmp, 'init', '-q', '--bare', '-b', 'main', remote);
      git(workspace, 'remote', 'add', 'origin', remote);
      git(workspace, 'push', '-q', '-u', 'origin', 'main');
      await expect(userGit().commit(at(), { message: 'x', amend: true, confirm: { head: head(workspace) } })).rejects.toMatchObject({ code: 'pushed' });
    });
  });

  describe('discard (G3)', () => {
    it('discards exactly the files confirmed: modified, staged, added and untracked', async () => {
      write(workspace, { 'a.txt': 'A\n', 'b.txt': 'B\n', 'added.txt': 'n\n', 'loose.txt': 'u\n' });
      git(workspace, 'add', 'b.txt', 'added.txt');
      const files = ['a.txt', 'added.txt', 'b.txt', 'loose.txt'];
      await userGit().discard(at(), { paths: files, confirm: { files: [...files].reverse() } });
      expect(porcelain(workspace)).toEqual([]);
      expect(fs.readFileSync(path.join(workspace, 'a.txt'), 'utf8')).toBe('a\n');
      expect(fs.existsSync(path.join(workspace, 'loose.txt'))).toBe(false);
      expect(fs.existsSync(path.join(workspace, 'added.txt'))).toBe(false);
    });

    // Bug: only the new name was put back to HEAD, which has none, so the file was gone under both names.
    it('discards a rename back to the old name', async () => {
      git(workspace, 'mv', 'b.txt', 'moved.txt');
      await userGit().discard(at(), { paths: ['moved.txt'], confirm: { files: ['moved.txt'] } });
      expect(porcelain(workspace)).toEqual([]);
      expect(fs.readFileSync(path.join(workspace, 'b.txt'), 'utf8')).toBe('b\n');
      expect(fs.existsSync(path.join(workspace, 'moved.txt'))).toBe(false);
    });

    it.each(['', 'b.txt\n'])('leaves a file made since at the old name of a rename it discards (ignored: %j)', async (ignored) => {
      git(workspace, 'mv', 'b.txt', 'moved.txt');
      write(workspace, { 'b.txt': 'new here\n' });
      fs.writeFileSync(path.join(workspace, '.git', 'info', 'exclude'), ignored);
      await userGit().discard(at(), { paths: ['moved.txt'], confirm: { files: ['moved.txt'] } });
      expect(fs.readFileSync(path.join(workspace, 'b.txt'), 'utf8')).toBe('new here\n');
    });

    // Bug: git writes the old name back over a link to nowhere, and over whatever stands in place of its folder.
    it.each(['b.txt', 'sub'])('leaves a link to nowhere made since at %s, on the old path of a rename it discards', async (link) => {
      write(workspace, { 'sub/b.txt': 'sub b\n' });
      git(workspace, 'add', '-A');
      git(workspace, 'commit', '-q', '-m', 'sub');
      git(workspace, 'mv', link === 'sub' ? 'sub/b.txt' : 'b.txt', 'moved.txt');
      if (link === 'sub') fs.rmSync(path.join(workspace, 'sub'), { recursive: true, force: true });
      fs.symlinkSync('nowhere', path.join(workspace, link));
      await userGit().discard(at(), { paths: ['moved.txt'], confirm: { files: ['moved.txt'] } });
      expect(fs.readlinkSync(path.join(workspace, link))).toBe('nowhere');
    });

    it('leaves a file made since in place of the old folder of a rename it discards', async () => {
      write(workspace, { 'sub/b.txt': 'sub b\n' });
      git(workspace, 'add', '-A');
      git(workspace, 'commit', '-q', '-m', 'sub');
      git(workspace, 'mv', 'sub/b.txt', 'moved.txt');
      fs.rmSync(path.join(workspace, 'sub'), { recursive: true, force: true });
      write(workspace, { sub: 'new here\n' });
      await userGit().discard(at(), { paths: ['moved.txt'], confirm: { files: ['moved.txt'] } });
      expect(fs.readFileSync(path.join(workspace, 'sub'), 'utf8')).toBe('new here\n');
    });

    it('discards a rename and the new file at its old name together', async () => {
      git(workspace, 'mv', 'b.txt', 'moved.txt');
      write(workspace, { 'b.txt': 'new here\n' });
      await userGit().discard(at(), { paths: ['b.txt', 'moved.txt'], confirm: { files: ['b.txt', 'moved.txt'] } });
      expect(porcelain(workspace)).toEqual([]);
      expect(fs.readFileSync(path.join(workspace, 'b.txt'), 'utf8')).toBe('b\n');
    });

    // Bug: git puts the deleted file back over a folder made at its name, and everything in that folder was gone.
    it('refuses to put a deleted file back over a folder holding a new file it did not name', async () => {
      fs.rmSync(path.join(workspace, 'b.txt'));
      write(workspace, { 'b.txt/new.ts': 'new here\n' });
      const before = porcelain(workspace);
      await expect(userGit().discard(at(), { paths: ['b.txt'], confirm: { files: ['b.txt'] } }))
        .rejects.toMatchObject({ code: 'refused', message: expect.stringContaining('b.txt/new.ts') });
      expect(fs.readFileSync(path.join(workspace, 'b.txt', 'new.ts'), 'utf8')).toBe('new here\n');
      expect(porcelain(workspace)).toEqual(before);
    });

    describe('with something else where a deleted file goes back', () => {
      const ignoresCase = fs.existsSync(__filename.toUpperCase()) && fs.existsSync(__filename.toLowerCase());
      const remove = (file: string) => fs.rmSync(path.join(workspace, file), { recursive: true });
      const text = (file: string) => fs.readFileSync(path.join(workspace, file), 'utf8');
      const exclude = (pattern: string) => fs.writeFileSync(path.join(workspace, '.git', 'info', 'exclude'), `${pattern}\n`);
      const discard = (...files: string[]) => userGit().discard(at(), { paths: files, confirm: { files } });

      /** Refused naming `unnamed`, with the status as it was; the caller checks the bytes. */
      async function refuses(files: string[], unnamed: string): Promise<void> {
        const before = porcelain(workspace);
        await expect(discard(...files)).rejects.toMatchObject({ code: 'refused', message: expect.stringContaining(`"${unnamed}"`) });
        expect(porcelain(workspace)).toEqual(before);
      }

      beforeEach(() => {
        write(workspace, { 'dir/a.ts': 'a\n' });
        git(workspace, 'add', '-A');
        git(workspace, 'commit', '-q', '-m', 'dir');
      });

      it('refuses for a file git ignores, which the status does not show', async () => {
        exclude('secret.env');
        remove('b.txt');
        write(workspace, { 'b.txt/deep/secret.env': 'mine\n' });
        await refuses(['b.txt'], 'b.txt/deep/secret.env');
        expect(text('b.txt/deep/secret.env')).toBe('mine\n');
      });

      it('refuses for a staged new file, and for one of two left unnamed', async () => {
        remove('b.txt');
        write(workspace, { 'b.txt/one.ts': '1\n', 'b.txt/two.ts': '2\n' });
        git(workspace, 'add', '-A');
        await refuses(['b.txt', 'b.txt/one.ts'], 'b.txt/two.ts');
        expect([text('b.txt/one.ts'), text('b.txt/two.ts')]).toEqual(['1\n', '2\n']);
      });

      it('refuses for a new file in place of the folder of a deleted one', async () => {
        remove('dir');
        write(workspace, { dir: 'mine\n' });
        await refuses(['dir/a.ts'], 'dir');
        expect(text('dir')).toBe('mine\n');
      });

      it('refuses for a link in place of the folder of a deleted one', async () => {
        remove('dir');
        fs.symlinkSync('nowhere', path.join(workspace, 'dir'));
        await refuses(['dir/a.ts'], 'dir');
        expect(fs.readlinkSync(path.join(workspace, 'dir'))).toBe('nowhere');
      });

      it('refuses in a workspace that is a folder of its repository', async () => {
        remove('dir/a.ts');
        write(workspace, { 'dir/a.ts/new.ts': 'mine\n' });
        await expect(userGit().discard({ workspace: path.join(workspace, 'dir') }, { paths: ['a.ts'], confirm: { files: ['a.ts'] } }))
          .rejects.toMatchObject({ code: 'refused', message: expect.stringContaining('"a.ts/new.ts"') });
        expect(text('dir/a.ts/new.ts')).toBe('mine\n');
      });

      it('does nothing to the other files discarded with a blocked one', async () => {
        remove('b.txt');
        write(workspace, { 'b.txt/new.ts': 'mine\n', 'a.txt': 'A\n', 'added.txt': 'n\n', 'loose.txt': 'u\n' });
        git(workspace, 'add', 'added.txt');
        await refuses(['a.txt', 'added.txt', 'b.txt', 'loose.txt'], 'b.txt/new.ts');
        expect(['a.txt', 'added.txt', 'b.txt/new.ts', 'loose.txt'].map(text)).toEqual(['A\n', 'n\n', 'mine\n', 'u\n']);
      });

      it('does nothing to the other files of a patch with a blocked one', async () => {
        remove('b.txt');
        write(workspace, { 'b.txt/new.ts': 'mine\n', 'a.txt': 'A\n' });
        const hunks = git(workspace, 'diff', '--', 'a.txt', 'b.txt');
        await expect(userGit().discard(at(), { hunks, confirm: { files: ['a.txt', 'b.txt'] } })).rejects.toMatchObject({ code: 'refused' });
        expect([text('a.txt'), text('b.txt/new.ts')]).toEqual(['A\n', 'mine\n']);
      });

      it.each([false, true])('puts it back once every file in the way is named too (staged: %j)', async (staged) => {
        remove('b.txt');
        remove('dir');
        write(workspace, { 'b.txt/deep/new.ts': 'one\n', dir: 'two\n' });
        if (staged) git(workspace, 'add', '-A');
        await discard('b.txt', 'b.txt/deep/new.ts', 'dir', 'dir/a.ts');
        expect(porcelain(workspace)).toEqual([]);
        expect([text('b.txt'), text('dir/a.ts')]).toEqual(['b\n', 'a\n']);
      });

      it('puts it back over folders holding no file', async () => {
        remove('b.txt');
        fs.mkdirSync(path.join(workspace, 'b.txt', 'deep'), { recursive: true });
        await discard('b.txt');
        expect(text('b.txt')).toBe('b\n');
      });

      it('puts back a submodule moved to another commit, leaving its folder alone', async () => {
        const sub = path.join(workspace, 'sub');
        repo(sub, { 'f.txt': '1\n' });
        git(workspace, 'add', 'sub');
        git(workspace, 'commit', '-q', '-m', 'sub');
        const pinned = head(sub);
        write(sub, { 'f.txt': '2\n' });
        git(sub, 'commit', '-q', '-am', 'two');
        git(workspace, 'add', 'sub');
        await discard('sub');
        expect(git(workspace, 'rev-parse', ':sub').trim()).toBe(pinned);
        expect(text('sub/f.txt')).toBe('2\n');
      });

      it('keeps a new folder at the new name of a rename it discards', async () => {
        git(workspace, 'mv', 'b.txt', 'moved.txt');
        remove('moved.txt');
        write(workspace, { 'moved.txt/new.ts': 'mine\n' });
        await discard('moved.txt');
        expect(porcelain(workspace)).toEqual(['?? moved.txt/new.ts']);
        expect([text('b.txt'), text('moved.txt/new.ts')]).toEqual(['b\n', 'mine\n']);
      });

      // Bug: git rm follows a link in place of the added file's folder, and deleted the file it leads to.
      it.each(['link', 'folder'])('only unstages an added file since replaced by a %s', async (by) => {
        write(workspace, { 'n/x.ts': 'x\n', 'real/x.ts': 'mine\n' });
        git(workspace, 'add', 'n');
        remove(by === 'link' ? 'n' : 'n/x.ts');
        if (by === 'link') fs.symlinkSync(path.join(workspace, 'real'), path.join(workspace, 'n'), 'junction');
        else write(workspace, { 'n/x.ts/new.ts': 'mine too\n' });
        await discard('n/x.ts');
        expect(git(workspace, 'ls-files', 'n')).toBe('');
        expect(text('real/x.ts')).toBe('mine\n');
        if (by === 'folder') expect(text('n/x.ts/new.ts')).toBe('mine too\n');
      });

      it.each(['file', 'link'])('refuses for a new %s in place of the folder above a deleted submodule', async (by) => {
        repo(path.join(workspace, 'vendor/sub'), { 'f.txt': '1\n' });
        repo(path.join(workspace, 'real/sub'), { 'f.txt': 'mine\n' });
        exclude('real');
        git(workspace, 'add', 'vendor/sub');
        git(workspace, 'commit', '-q', '-m', 'sub');
        remove('vendor');
        if (by === 'file') write(workspace, { vendor: 'mine\n' });
        else fs.symlinkSync(path.join(workspace, 'real'), path.join(workspace, 'vendor'), 'junction');
        await refuses(['vendor/sub'], 'vendor');
        expect(text(by === 'file' ? 'vendor' : 'vendor/sub/f.txt')).toBe('mine\n');
        // Git for Windows does not list a junction as a change, so there it can only be moved away; unlinking it leaves what it leads to.
        if (by === 'link' && process.platform === 'win32') {
          fs.unlinkSync(path.join(workspace, 'vendor'));
          await discard('vendor/sub');
        } else {
          await discard('vendor', 'vendor/sub');
        }
        expect(fs.readdirSync(path.join(workspace, 'vendor/sub'))).toEqual([]);
        expect(porcelain(workspace)).toEqual([]);
        expect(text('real/sub/f.txt')).toBe('mine\n');
      });

      it('puts back a deleted submodule, keeping the new files in its folder', async () => {
        repo(path.join(workspace, 'sub'), { 'f.txt': '1\n' });
        git(workspace, 'add', 'sub');
        git(workspace, 'commit', '-q', '-m', 'sub');
        git(workspace, 'rm', '-q', '--cached', 'sub');
        remove('sub');
        write(workspace, { 'sub/new.ts': 'mine\n' });
        await discard('sub');
        expect(git(workspace, 'diff', '--cached', '--name-only')).toBe('');
        expect(text('sub/new.ts')).toBe('mine\n');
      });

      // Bug: git drops staged files that collide with the one it puts back, and with no copy on disk their text was gone.
      it('refuses for a staged new file no longer on disk, below the deleted one or in place of its folder', async () => {
        remove('b.txt');
        remove('dir');
        write(workspace, { 'b.txt/new.ts': 'mine\n', dir: 'mine too\n' });
        git(workspace, 'add', '-A');
        remove('b.txt');
        remove('dir');
        await refuses(['b.txt'], 'b.txt/new.ts');
        await refuses(['dir/a.ts'], 'dir');
        expect([git(workspace, 'show', ':b.txt/new.ts'), git(workspace, 'show', ':dir')]).toEqual(['mine\n', 'mine too\n']);
        await discard('b.txt', 'b.txt/new.ts', 'dir', 'dir/a.ts');
        expect(porcelain(workspace)).toEqual([]);
        expect([text('b.txt'), text('dir/a.ts')]).toEqual(['b\n', 'a\n']);
      });

      it('keeps a staged new file no longer on disk at the old name of a rename it discards', async () => {
        git(workspace, 'mv', 'b.txt', 'moved.txt');
        write(workspace, { 'b.txt/new.ts': 'mine\n' });
        git(workspace, 'add', '-A');
        remove('b.txt');
        await discard('moved.txt');
        expect(git(workspace, 'show', ':b.txt/new.ts')).toBe('mine\n');
      });

      describe('a submodule just added', () => {
        beforeEach(() => {
          repo(path.join(tmp, 'source'), { 'f.txt': '1\n', '.gitignore': 'secret.env\n' });
          git(workspace, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', path.join(tmp, 'source'), 'sub');
        });

        // Bug: only its entry went, and its folder stayed behind as a new one.
        it('goes with its folder', async () => {
          await discard('.gitmodules', 'sub');
          expect(porcelain(workspace)).toEqual([]);
          expect(fs.existsSync(path.join(workspace, 'sub'))).toBe(false);
        });

        // Bug: git names its folder as the disk does, and one opened under another name (letter case, an 8.3 short name) did not match.
        it.skipIf(!ignoresCase)('goes with its folder in a workspace opened in other letters', async () => {
          const files = ['.gitmodules', 'sub'];
          await userGit().discard({ workspace: path.join(tmp, 'WS') }, { paths: files, confirm: { files } });
          expect(porcelain(workspace)).toEqual([]);
          expect(fs.existsSync(path.join(workspace, 'sub'))).toBe(false);
        });

        it.each(['f.txt', 'new.ts', 'secret.env'])('keeps its folder while %s in it is committed nowhere', async (file) => {
          write(workspace, { [`sub/${file}`]: 'mine\n' });
          await discard('.gitmodules', 'sub');
          expect(git(workspace, 'ls-files', 'sub')).toBe('');
          expect(text(`sub/${file}`)).toBe('mine\n');
        });

        it('keeps the folder of a repository whose history is only there', async () => {
          repo(path.join(workspace, 'own'), { 'f.txt': 'mine\n' });
          git(workspace, 'add', 'own');
          await discard('own');
          expect(git(workspace, 'ls-files', 'own')).toBe('');
          expect(git(path.join(workspace, 'own'), 'show', 'HEAD:f.txt')).toBe('mine\n');
        });

        it('keeps its folder while a repository inside it is checked out', async () => {
          const sub = path.join(workspace, 'sub');
          repo(path.join(sub, 'inner'), { 'f.txt': 'mine\n' });
          git(sub, 'add', 'inner');
          configure(sub);
          git(sub, 'commit', '-q', '-m', 'inner');
          await discard('.gitmodules', 'sub');
          expect(text('sub/inner/f.txt')).toBe('mine\n');
        });
      });

      describe.skipIf(!ignoresCase)('on a disk that ignores case', () => {
        it.each(['untracked', 'staged', 'ignored'])('refuses for a file in a folder spelled in other letters (%s)', async (state) => {
          git(workspace, 'rm', '-q', '-r', 'dir');
          if (state === 'ignored') exclude('Dir/');
          write(workspace, { 'Dir/a.ts': 'mine\n' });
          if (state === 'staged') git(workspace, 'add', 'Dir/a.ts');
          await refuses(['dir/a.ts'], 'Dir/a.ts');
          expect(text('Dir/a.ts')).toBe('mine\n');
          if (state === 'ignored') return;
          await discard('Dir/a.ts', 'dir/a.ts');
          expect(porcelain(workspace)).toEqual([]);
          expect(text('dir/a.ts')).toBe('a\n');
        });

        it('refuses the old name alone of a folder renamed to other letters, and takes the new one', async () => {
          git(workspace, 'mv', 'dir', 'between');
          git(workspace, 'mv', 'between', 'Dir');
          write(workspace, { 'Dir/a.ts': 'a\nedit\n' });
          await refuses(['dir/a.ts'], 'Dir/a.ts');
          expect(text('Dir/a.ts')).toBe('a\nedit\n');
          write(workspace, { 'Dir/a.ts': 'a\n' });
          await discard('Dir/a.ts');
          expect(porcelain(workspace)).toEqual([]);
          expect(text('dir/a.ts')).toBe('a\n');
        });

        it('refuses for a folder, a parent and a staged deletion\'s file spelled in other letters', async () => {
          remove('b.txt');
          remove('dir');
          git(workspace, 'rm', '-q', 'a.txt');
          write(workspace, { 'B.txt/new.ts': '1\n', Dir: '2\n', 'A.txt': '3\n' });
          await refuses(['b.txt'], 'B.txt/new.ts');
          await refuses(['dir/a.ts'], 'Dir');
          await refuses(['a.txt'], 'A.txt');
          expect(['B.txt/new.ts', 'Dir', 'A.txt'].map(text)).toEqual(['1\n', '2\n', '3\n']);
        });

        it('puts them back once those are named too', async () => {
          remove('b.txt');
          remove('dir');
          git(workspace, 'rm', '-q', 'a.txt');
          write(workspace, { 'B.txt/new.ts': '1\n', Dir: '2\n', 'A.txt': '3\n' });
          await discard('A.txt', 'B.txt/new.ts', 'Dir', 'a.txt', 'b.txt', 'dir/a.ts');
          expect(porcelain(workspace)).toEqual([]);
          expect(['a.txt', 'b.txt', 'dir/a.ts'].map(text)).toEqual(['a\n', 'b\n', 'a\n']);
        });

        it('discards edits to a file whose own name changed case', async () => {
          fs.renameSync(path.join(workspace, 'b.txt'), path.join(workspace, 'B.txt'));
          write(workspace, { 'B.txt': 'edit\n' });
          await discard('b.txt');
          expect(text('b.txt')).toBe('b\n');
        });
      });
    });

    describe('decides everything before it touches a file', () => {
      const ignoresCase = fs.existsSync(__filename.toUpperCase()) && fs.existsSync(__filename.toLowerCase());
      const text = (file: string) => fs.readFileSync(path.join(workspace, file), 'utf8');
      const exclude = (pattern: string) => fs.writeFileSync(path.join(workspace, '.git', 'info', 'exclude'), `${pattern}\n`);
      const discard = (...files: string[]) => userGit().discard(at(), { paths: files, confirm: { files } });

      /** Refused in a sentence naming `named`, with the status and every file of `kept` as they were. */
      async function refuses(files: string[], named: string, kept: Record<string, string>): Promise<void> {
        const before = porcelain(workspace);
        await expect(discard(...files)).rejects.toMatchObject({ code: 'refused', message: expect.stringMatching(/^Nothing was discarded: /) });
        await expect(discard(...files)).rejects.toMatchObject({ message: expect.stringContaining(`"${named}"`) });
        expect(porcelain(workspace)).toEqual(before);
        for (const [file, content] of Object.entries(kept)) expect(text(file)).toBe(content);
      }

      // Bug: the deletion's row says nothing of the edits, and the committed version was written over them.
      it('refuses a staged deletion whose file, ignored now, is still there with edits', async () => {
        git(workspace, 'rm', '-q', '--cached', 'b.txt');
        exclude('b.txt');
        write(workspace, { 'a.txt': 'A\n', 'b.txt': 'mine\n' });
        await refuses(['a.txt', 'b.txt'], 'b.txt', { 'a.txt': 'A\n', 'b.txt': 'mine\n' });
      });

      // Bug: the file was deleted, and its deletion stayed staged.
      it('refuses a staged deletion whose file is listed as new too, and takes it once unstaged', async () => {
        git(workspace, 'rm', '-q', '--cached', 'b.txt');
        write(workspace, { 'b.txt': 'mine\n' });
        await refuses(['b.txt'], 'b.txt', { 'b.txt': 'mine\n' });
        await userGit().unstage(at(), { paths: ['b.txt'] });
        expect(porcelain(workspace)).toEqual([' M b.txt']);
        await discard('b.txt');
        expect(porcelain(workspace)).toEqual([]);
        expect(text('b.txt')).toBe('b\n');
      });

      it('refuses a staged deletion whose file was marked with `git add -N` since', async () => {
        git(workspace, 'rm', '-q', '--cached', 'b.txt');
        write(workspace, { 'b.txt': 'mine\n' });
        git(workspace, 'add', '-N', 'b.txt');
        await refuses(['b.txt'], 'b.txt', { 'b.txt': 'mine\n' });
      });

      it('refuses a staged deletion whose file is a link now', async () => {
        git(workspace, 'rm', '-q', '--cached', 'b.txt');
        fs.rmSync(path.join(workspace, 'b.txt'));
        fs.symlinkSync('a.txt', path.join(workspace, 'b.txt'));
        await refuses(['b.txt'], 'b.txt', {});
        expect(fs.readlinkSync(path.join(workspace, 'b.txt'))).toBe('a.txt');
      });

      it('refuses the old name of a rename where an ignored file stands', async () => {
        git(workspace, 'mv', 'b.txt', 'moved.txt');
        exclude('b.txt');
        write(workspace, { 'b.txt': 'mine\n' });
        await refuses(['b.txt'], 'b.txt', { 'b.txt': 'mine\n', 'moved.txt': 'b\n' });
      });

      it.each([false, true])('puts a staged deletion back whose file is still there as committed (ignored: %j)', async (ignored) => {
        const name = 'dir/two "words"\u00e9.txt';
        write(workspace, process.platform === 'win32' ? { 'dir/two.txt': 'b\n' } : { [name]: 'b\n' });
        const file = process.platform === 'win32' ? 'dir/two.txt' : name;
        git(workspace, 'add', '-A');
        git(workspace, 'commit', '-q', '-m', 'dir');
        git(workspace, 'rm', '-q', '--cached', file);
        if (ignored) exclude('dir/');
        await userGit().discard({ workspace: path.join(workspace, 'dir') }, { paths: [path.basename(file)], confirm: { files: [path.basename(file)] } });
        expect(porcelain(workspace)).toEqual([]);
        expect(text(file)).toBe('b\n');
      });

      // Bug: the files before it in the list were discarded, then it failed on the folder, and the rest stayed.
      it('refuses a repository of its own among the files, and does nothing to the others', async () => {
        write(workspace, { 'a.txt': 'A\n', 'new.txt': 'n\n', 'z.txt': 'z\n' });
        repo(path.join(workspace, 'sub'), { 'f.txt': '1\n' });
        expect(porcelain(workspace)).toContain('?? sub/');
        await refuses(['a.txt', 'new.txt', 'sub/', 'z.txt'], 'sub/', { 'a.txt': 'A\n', 'new.txt': 'n\n', 'sub/f.txt': '1\n', 'z.txt': 'z\n' });
        await discard('a.txt', 'new.txt', 'z.txt');
        expect(porcelain(workspace)).toEqual(['?? sub/']);
      });

      it('refuses a file in a conflict that the last commit does not have, and does nothing to the others', async () => {
        git(workspace, 'switch', '-q', '-c', 'side');
        write(workspace, { 'a.txt': 'side\n' });
        git(workspace, 'commit', '-q', '-am', 'side');
        git(workspace, 'switch', '-q', 'main');
        git(workspace, 'rm', '-q', 'a.txt');
        git(workspace, 'commit', '-q', '-m', 'gone');
        expect(() => git(workspace, 'merge', '-q', 'side')).toThrow();
        write(workspace, { 'm.txt': 'm\n' });
        git(workspace, 'add', 'm.txt');
        expect(porcelain(workspace)).toEqual(['A  m.txt', 'DU a.txt']);
        await refuses(['a.txt', 'm.txt'], 'a.txt', { 'a.txt': 'side\n', 'm.txt': 'm\n' });
      });

      // Bug: with `submodule.recurse` on, git checked the submodule out again over the edits in it.
      it('leaves the edits in a submodule alone, whatever `submodule.recurse` says', async () => {
        repo(path.join(tmp, 'source'), { 'f.txt': '1\n' });
        git(workspace, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', path.join(tmp, 'source'), 'sub');
        git(workspace, 'commit', '-q', '-m', 'sub');
        git(workspace, 'config', 'submodule.recurse', 'true');
        const sub = path.join(workspace, 'sub');
        configure(sub);
        write(sub, { 'f.txt': '2\n' });
        git(sub, 'commit', '-q', '-am', 'two');
        write(sub, { 'f.txt': 'mine\n' });
        await discard('sub');
        expect(text('sub/f.txt')).toBe('mine\n');
        expect(git(sub, 'show', 'HEAD:f.txt')).toBe('2\n');
      });

      /** Git, on a system that takes no command line longer than Windows does. */
      const shortLines: GitExecFn = async (file, args, opts) => {
        if (args.join(' ').length > 32_000) throw Object.assign(new Error('spawn E2BIG'), { code: 'E2BIG' });
        return defaultExecFile(file, args, opts);
      };

      // Bug: the new file was deleted, then the names of the others did not fit in one command and they stayed.
      it('discards more files than one command line can name', async () => {
        const many = Array.from({ length: 300 }, (_, i) => `${'n'.repeat(120)}${i}.txt`);
        write(workspace, Object.fromEntries(many.map((file) => [file, 'x\n'])));
        git(workspace, 'add', '-A');
        git(workspace, 'commit', '-q', '-m', 'many');
        write(workspace, { ...Object.fromEntries(many.map((file) => [file, 'y\n'])), 'added.txt': 'n\n' });
        git(workspace, 'add', 'added.txt');
        const files = ['added.txt', ...many];
        await createUserGit({ ...deps(), exec: shortLines }).discard(at(), { paths: files, confirm: { files } });
        expect(porcelain(workspace)).toEqual([]);
      });

      it('discards what is staged and what is marked with `git add -N` before the first commit', async () => {
        const fresh = path.join(tmp, 'fresh');
        fs.mkdirSync(fresh);
        git(fresh, 'init', '-q', '-b', 'main');
        configure(fresh);
        write(fresh, { 'a.txt': 'a\n', 'b.txt': 'b\n' });
        git(fresh, 'add', 'a.txt');
        git(fresh, 'add', '-N', 'b.txt');
        await userGit().discard({ workspace: fresh }, { paths: ['a.txt', 'b.txt'], confirm: { files: ['a.txt', 'b.txt'] } });
        expect(porcelain(fresh)).toEqual([]);
        expect(fs.readdirSync(fresh)).toEqual(['.git']);
      });

      describe.skipIf(!ignoresCase)('for one file listed under two letter cases', () => {
        beforeEach(() => {
          git(workspace, 'config', 'core.ignorecase', 'false');
          fs.renameSync(path.join(workspace, 'b.txt'), path.join(workspace, 'B.txt'));
          write(workspace, { 'B.txt': 'mine\n' });
          expect(porcelain(workspace)).toEqual([' M b.txt', '?? B.txt']);
        });

        it('refuses the new name alone', () => refuses(['B.txt'], 'b.txt', { 'B.txt': 'mine\n' }));

        it('goes back to the committed file with both', async () => {
          await discard('B.txt', 'b.txt');
          expect(porcelain(workspace)).toEqual([]);
          expect(text('b.txt')).toBe('b\n');
        });
      });

      // POSIX file modes; and root writes anywhere.
      describe.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('with a folder that cannot be written to', () => {
        const locked = () => path.join(workspace, 'locked');
        beforeEach(() => {
          write(workspace, { 'locked/x.txt': 'x\n' });
          git(workspace, 'add', '-A');
          git(workspace, 'commit', '-q', '-m', 'locked');
          write(workspace, { 'a.txt': 'A\n' });
        });
        afterEach(() => fs.chmodSync(locked(), 0o755));

        it('refuses an edited, a deleted and a new file in it, and does nothing to the others', async () => {
          write(workspace, { 'locked/x.txt': 'mine\n', 'locked/new.txt': 'n\n' });
          fs.chmodSync(locked(), 0o555);
          await refuses(['a.txt', 'locked/x.txt'], 'locked/x.txt', { 'a.txt': 'A\n', 'locked/x.txt': 'mine\n' });
          await refuses(['a.txt', 'locked/new.txt'], 'locked/new.txt', { 'a.txt': 'A\n', 'locked/new.txt': 'n\n' });
          fs.chmodSync(locked(), 0o755);
          fs.rmSync(path.join(locked(), 'x.txt'));
          fs.chmodSync(locked(), 0o555);
          await refuses(['a.txt', 'locked/x.txt'], 'locked/x.txt', { 'a.txt': 'A\n' });
        });

        it('refuses the hunks of a file in it with those of another', async () => {
          write(workspace, { 'locked/x.txt': 'mine\n' });
          const hunks = git(workspace, 'diff');
          fs.chmodSync(locked(), 0o555);
          await expect(userGit().discard(at(), { hunks, confirm: { files: ['a.txt', 'locked/x.txt'] } })).rejects.toMatchObject({ code: 'refused' });
          expect([text('a.txt'), text('locked/x.txt')]).toEqual(['A\n', 'mine\n']);
        });

        it('refuses to stash or pop a file in it, and does nothing to the others', async () => {
          write(workspace, { 'locked/x.txt': 'mine\n' });
          fs.chmodSync(locked(), 0o555);
          await expect(userGit().stash(at(), {})).rejects.toMatchObject({ code: 'refused', message: expect.stringContaining('"locked/x.txt"') });
          expect(git(workspace, 'stash', 'list')).toBe('');
          expect(porcelain(workspace)).toEqual([' M a.txt', ' M locked/x.txt']);
          fs.chmodSync(locked(), 0o755);
          const { stash } = await userGit().stash(at(), {});
          fs.chmodSync(locked(), 0o555);
          await expect(userGit().stashPop(at(), { stash: stash!.sha })).rejects.toMatchObject({ code: 'refused', message: expect.stringContaining('stash@{0}') });
          expect(porcelain(workspace)).toEqual([]);
        });
      });

      // Windows alone keeps a file another program has open from being replaced.
      it.skipIf(process.platform !== 'win32')('refuses a file another program holds open, and does nothing to the others', async () => {
        write(workspace, { 'a.txt': 'A\n', 'b.txt': 'mine\n' });
        const script = "$f = [IO.File]::Open($env:HELD, 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('held'); [void][Console]::In.ReadLine(); $f.Close()";
        const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, HELD: path.join(workspace, 'b.txt') }, stdio: ['pipe', 'pipe', 'inherit'] });
        const closed = new Promise((resolve) => holder.once('close', resolve));
        try {
          await new Promise((resolve, reject) => { holder.stdout.once('data', resolve); holder.once('error', reject); holder.once('exit', reject); });
          await refuses(['a.txt', 'b.txt'], 'b.txt', { 'a.txt': 'A\n', 'b.txt': 'mine\n' });
        } finally {
          holder.stdin.end('\n');
          await closed;
        }
        await discard('a.txt', 'b.txt');
        expect(porcelain(workspace)).toEqual([]);
      });
    });

    it('refuses when the confirmation names other files', async () => {
      write(workspace, { 'a.txt': 'A\n', 'b.txt': 'B\n' });
      await expect(userGit().discard(at(), { paths: ['a.txt', 'b.txt'], confirm: { files: ['a.txt'] } }))
        .rejects.toMatchObject({ code: 'confirm_stale', detail: { difference: { field: 'files', shown: ['a.txt'], now: ['a.txt', 'b.txt'] } } });
      expect(porcelain(workspace)).toEqual([' M a.txt', ' M b.txt']);
    });

    it('refuses a file that no longer has a change to discard', async () => {
      write(workspace, { 'a.txt': 'A\n' });
      await expect(userGit().discard(at(), { paths: ['a.txt', 'b.txt'], confirm: { files: ['a.txt', 'b.txt'] } }))
        .rejects.toMatchObject({ code: 'confirm_stale', detail: { difference: { field: 'files', now: ['a.txt'] } } });
      expect(porcelain(workspace)).toEqual([' M a.txt']);
    });

    it('discards one hunk, refusing it as stale once the file has moved', async () => {
      write(workspace, { 'a.txt': 'A\n' });
      const hunk = git(workspace, 'diff', '--', 'a.txt');
      write(workspace, { 'a.txt': 'something else\n' });
      await expect(userGit().discard(at(), { hunks: hunk, confirm: { files: ['a.txt'] } })).rejects.toMatchObject({ code: 'stale' });
      await expect(userGit().discard(at(), { hunks: hunk, confirm: { files: ['b.txt'] } })).rejects.toMatchObject({ code: 'confirm_stale' });
      write(workspace, { 'a.txt': 'A\n' });
      await userGit().discard(at(), { hunks: hunk, confirm: { files: ['a.txt'] } });
      expect(porcelain(workspace)).toEqual([]);
    });
  });

  describe('branches (G1, G3)', () => {
    it('creates a branch, and switches to it when asked', async () => {
      await userGit().createBranch(at(), { name: 'feature' });
      expect(git(workspace, 'branch', '--show-current').trim()).toBe('main');
      const answer = await userGit().createBranch(at(), { name: 'other', from: 'main', switch: true });
      expect(git(workspace, 'branch', '--show-current').trim()).toBe('other');
      expect(answer.repo.branch).toBe('other');
    });

    it('switches branch', async () => {
      git(workspace, 'branch', 'feature');
      await userGit().switchBranch(at(), { branch: 'feature' });
      expect(git(workspace, 'branch', '--show-current').trim()).toBe('feature');
    });

    it('refuses a name under ordewell/ for a create, a switch and a delete', async () => {
      git(workspace, 'branch', 'ordewell/run1/integration');
      await expect(userGit().createBranch(at(), { name: 'ordewell/mine' })).rejects.toMatchObject({ code: 'ordewell_branch' });
      await expect(userGit().switchBranch(at(), { branch: 'ordewell/run1/integration' })).rejects.toMatchObject({ code: 'ordewell_branch' });
      await expect(userGit().deleteBranch(at(), { branch: 'ordewell/run1/integration', confirm: { branch: 'ordewell/run1/integration', unmerged: false } }))
        .rejects.toMatchObject({ code: 'ordewell_branch' });
      expect(git(workspace, 'branch', '--list', 'ordewell/*').trim()).toBe('ordewell/run1/integration');
    });

    it('refuses a commit on an ordewell/ branch checked out by hand', async () => {
      git(workspace, 'switch', '-q', '-c', 'ordewell/run1/integration');
      write(workspace, { 'a.txt': 'A\n' });
      git(workspace, 'add', 'a.txt');
      await expect(userGit().commit(at(), { message: 'x' })).rejects.toMatchObject({ code: 'ordewell_branch' });
    });

    it('deletes a merged branch confirmed as merged', async () => {
      git(workspace, 'branch', 'feature');
      await userGit().deleteBranch(at(), { branch: 'feature', confirm: { branch: 'feature', unmerged: false } });
      expect(git(workspace, 'branch', '--list', 'feature')).toBe('');
    });

    it('deletes unmerged work only when the confirmation says it is unmerged', async () => {
      git(workspace, 'switch', '-q', '-c', 'feature');
      write(workspace, { 'a.txt': 'feature\n' });
      git(workspace, 'commit', '-q', '-am', 'feature work');
      git(workspace, 'switch', '-q', 'main');
      await expect(userGit().deleteBranch(at(), { branch: 'feature', confirm: { branch: 'feature', unmerged: false } }))
        .rejects.toMatchObject({ code: 'confirm_stale', detail: { difference: { field: 'unmerged', shown: false, now: true } } });
      expect(git(workspace, 'branch', '--list', 'feature').trim()).toBe('feature');
      await userGit().deleteBranch(at(), { branch: 'feature', confirm: { branch: 'feature', unmerged: true } });
      expect(git(workspace, 'branch', '--list', 'feature')).toBe('');
    });

    it('refuses a confirmation naming another branch', async () => {
      git(workspace, 'branch', 'feature');
      await expect(userGit().deleteBranch(at(), { branch: 'feature', confirm: { branch: 'other', unmerged: false } })).rejects.toMatchObject({ code: 'confirm_stale' });
    });

    it('refuses an action on a task worktree under .ordewell/worktrees', async () => {
      const worktree = path.join(workspace, '.ordewell/worktrees/run1/t1');
      git(workspace, 'worktree', 'add', '-q', '-b', 'side', worktree);
      await expect(userGit().commit({ workspace: worktree }, { message: 'x' })).rejects.toMatchObject({ code: 'not_checkout' });
    });
  });

  describe('the interlock (G7)', () => {
    const live = (over: Partial<LandingRun> = {}): LandingRun => ({ workspace, sessionId: 's1', runId: 'r1', repo: '.', branch: 'main', live: true, unmerged: true, ...over });

    beforeEach(() => git(workspace, 'branch', 'feature'));

    it('refuses a switch away from a live run\'s landing branch, naming the run', async () => {
      runs = [live()];
      await expect(userGit().switchBranch(at(), { branch: 'feature' }))
        .rejects.toMatchObject({ code: 'landing_branch_held', detail: { held: { sessionId: 's1', runId: 'r1', repo: '.', branch: 'main' } } });
      expect(git(workspace, 'branch', '--show-current').trim()).toBe('main');
    });

    it('refuses a create that switches away from it, creating nothing', async () => {
      runs = [live()];
      await expect(userGit().createBranch(at(), { name: 'fresh', switch: true })).rejects.toMatchObject({ code: 'landing_branch_held' });
      expect(git(workspace, 'branch', '--list', 'fresh')).toBe('');
    });

    it('refuses deleting the landing branch', async () => {
      runs = [live({ branch: 'feature' })];
      await expect(userGit().deleteBranch(at(), { branch: 'feature', confirm: { branch: 'feature', unmerged: false } })).rejects.toMatchObject({ code: 'landing_branch_held' });
    });

    it('allows everything else under a live run', async () => {
      runs = [live()];
      write(workspace, { 'a.txt': 'A\n' });
      git(workspace, 'add', 'a.txt');
      await userGit().commit(at(), { message: 'mine' });
      await userGit().createBranch(at(), { name: 'fresh' });
      await userGit().deleteBranch(at(), { branch: 'fresh', confirm: { branch: 'fresh', unmerged: false } });
    });

    it('allows a switch away from a settled run with a warning', async () => {
      runs = [live({ live: false })];
      const answer = await userGit().switchBranch(at(), { branch: 'feature' });
      expect(answer.warning).toMatch(/Merge all/);
      expect(git(workspace, 'branch', '--show-current').trim()).toBe('feature');
    });
  });

  describe('timeline recording (G6)', () => {
    const live: LandingRun = { workspace, sessionId: 's1', runId: 'r1', repo: '.', branch: 'main', live: true, unmerged: false };
    const held = { sessionId: 's1', runId: 'r1', repo: '.', branch: 'main' };

    it('records a commit, a stash, a discard and a save on a live run\'s landing branch', async () => {
      runs = [live];
      write(workspace, { 'a.txt': 'A\n' });
      git(workspace, 'add', 'a.txt');
      await userGit().commit(at(), { message: 'mine' });
      write(workspace, { 'b.txt': 'B\n' });
      await userGit().stash(at(), {});
      write(workspace, { 'b.txt': 'B\n' });
      await userGit().discard(at(), { paths: ['b.txt'], confirm: { files: ['b.txt'] } });
      await userGit().save(at(), { path: 'b.txt', text: 'saved\n', baseHash: sha256('b\n') });
      expect(recorded).toEqual([
        { held, text: 'You committed "mine" on main.' },
        { held, text: 'You stashed changes on main.' },
        { held, text: 'You discarded changes to b.txt on main.' },
        { held, text: 'You saved b.txt on main.' },
      ]);
    });

    it('records nothing on another branch, under a settled run, or for a stage', async () => {
      runs = [{ ...live, live: false }];
      write(workspace, { 'a.txt': 'A\n' });
      git(workspace, 'add', 'a.txt');
      await userGit().commit(at(), { message: 'settled' });
      runs = [live];
      write(workspace, { 'b.txt': 'B\n' });
      await userGit().stage(at(), { paths: ['b.txt'] });
      git(workspace, 'switch', '-q', '-c', 'feature');
      await userGit().commit(at(), { message: 'elsewhere' });
      expect(recorded).toEqual([]);
    });
  });

  describe('stash (G8)', () => {
    it('stashes only the paths named, names the stash it made, and pops it by that name', async () => {
      write(workspace, { 'a.txt': 'A\n', 'b.txt': 'B\n', 'c.txt': 'c\n' });
      const answer = await userGit().stash(at(), { paths: ['a.txt', 'c.txt'], message: 'ordewell: before Merge all of r1' });
      expect(porcelain(workspace)).toEqual([' M b.txt']);
      const [sha, subject] = git(workspace, 'stash', 'list', '--format=%H%x00%gs').trim().split('\0');
      expect(answer.stash).toEqual({ sha, message: subject });
      expect(subject).toContain('ordewell: before Merge all of r1');
      // Another stash on top: the pop still takes the one it names.
      write(workspace, { 'b.txt': 'other\n' });
      git(workspace, 'stash', 'push', '-q', '-m', 'on top');
      await userGit().stashPop(at(), { stash: sha });
      expect(porcelain(workspace)).toEqual([' M a.txt', '?? c.txt']);
      expect(git(workspace, 'stash', 'list', '--format=%gs').trim()).toContain('on top');
    });

    /** A file staged and then edited again, stashed by its name, with what the merge between brought. */
    async function stagedApart(merged: () => void): Promise<string> {
      write(workspace, { 'a.txt': 'top\n1\n2\n3\n4\nend\n' });
      git(workspace, 'commit', '-q', '-am', 'long');
      write(workspace, { 'a.txt': 'top\n1\n2\n3\n4\nstaged\n' });
      git(workspace, 'add', 'a.txt');
      write(workspace, { 'a.txt': 'top\n1\n2\n3\n4\nedited\n' });
      const { stash } = await userGit().stash(at(), { paths: ['a.txt'] });
      merged();
      return stash!.sha;
    }

    it('gives back what was staged of a file edited since, beside what a merge changed in it', async () => {
      const sha = await stagedApart(() => { write(workspace, { 'a.txt': 'merged\n1\n2\n3\n4\nend\n' }); git(workspace, 'commit', '-q', '-am', 'merge'); });

      expect((await userGit().stashPop(at(), { stash: sha })).warning).toBeUndefined();

      expect([git(workspace, 'show', ':a.txt'), fs.readFileSync(path.join(workspace, 'a.txt'), 'utf8')]).toEqual(['merged\n1\n2\n3\n4\nstaged\n', 'merged\n1\n2\n3\n4\nedited\n']);
      expect(git(workspace, 'stash', 'list')).toBe('');
    });

    it('keeps the stash, and says so, where what was staged cannot be staged again beside what is staged now', async () => {
      const sha = await stagedApart(() => { write(workspace, { 'b.txt': 'mine\n' }); git(workspace, 'add', 'b.txt'); });

      expect((await userGit().stashPop(at(), { stash: sha })).warning).toContain('a.txt');

      expect(porcelain(workspace)).toEqual([' M a.txt', 'M  b.txt']);
      expect(git(workspace, 'show', `${sha}^2:a.txt`)).toContain('staged');
      expect(git(workspace, 'stash', 'list', '--format=%H').trim()).toBe(sha);
    });

    it('leaves what else is staged, and the stash, where the files were edited again', async () => {
      const sha = await stagedApart(() => { write(workspace, { 'a.txt': 'later\n', 'b.txt': 'mine\n' }); git(workspace, 'add', 'b.txt'); });

      await expect(userGit().stashPop(at(), { stash: sha })).rejects.toMatchObject({ code: 'git_failed' });

      expect(porcelain(workspace)).toEqual([' M a.txt', 'M  b.txt']);
      expect(git(workspace, 'stash', 'list', '--format=%H').trim()).toBe(sha);
    });

    it('drops the stash of a file with one version of it, though another was staged all along', async () => {
      write(workspace, { 'a.txt': 'A\n', 'b.txt': 'mine\n' });
      git(workspace, 'add', 'b.txt');
      const { stash } = await userGit().stash(at(), { paths: ['a.txt'] });

      expect((await userGit().stashPop(at(), { stash: stash!.sha })).warning).toBeUndefined();

      expect(porcelain(workspace)).toEqual([' M a.txt', 'M  b.txt']);
      expect(git(workspace, 'stash', 'list')).toBe('');
    });

    // Bug: git made the stash and then failed on the path that was gone, so the changes stayed and each try left a stash.
    it.each([
      ['deletion', () => git(workspace, 'rm', '-q', 'b.txt'), ['D b.txt']],
      ['rename', () => git(workspace, 'mv', 'b.txt', 'moved.txt'), ['A moved.txt', 'D b.txt']],
    ])('stashes a staged %s with the rest, and pops it', async (_what, change, popped) => {
      write(workspace, { 'a.txt': 'A\n', 'c.txt': 'c\n' });
      change();
      const { stash } = await userGit().stash(at(), {});
      expect(porcelain(workspace)).toEqual([]);
      expect(git(workspace, 'stash', 'list', '--format=%H').trim()).toBe(stash!.sha);
      await userGit().stashPop(at(), { stash: stash!.sha });
      expect(porcelain(workspace).map((line) => line.trim().replace(/\s+/, ' ')).sort()).toEqual(['M a.txt', '?? c.txt', ...popped].sort());
    });

    // Bug: Merge all names only the files the run changed too, and the other half of the rename stayed staged in the merge's way.
    it.each(['b.txt', 'moved.txt'])('stashes a staged rename whole when only %s is named, and pops it', async (named) => {
      git(workspace, 'mv', 'b.txt', 'moved.txt');
      write(workspace, { 'a.txt': 'A\n', 'moved.txt': 'b\nedited\n' });
      const { stash } = await userGit().stash(at(), { paths: [named] });
      expect(porcelain(workspace)).toEqual([' M a.txt']);
      expect(fs.readFileSync(path.join(workspace, 'b.txt'), 'utf8')).toBe('b\n');
      await userGit().stashPop(at(), { stash: stash!.sha });
      expect(fs.existsSync(path.join(workspace, 'b.txt'))).toBe(false);
      expect(fs.readFileSync(path.join(workspace, 'moved.txt'), 'utf8')).toBe('b\nedited\n');
      expect(git(workspace, 'stash', 'list')).toBe('');
    });

    // Unstaged and left so, the deletion would be missing from the merge the person then commits.
    it('leaves a staged deletion staged when git refuses the stash', async () => {
      git(workspace, 'switch', '-q', '-c', 'side');
      git(workspace, 'rm', '-q', 'b.txt');
      write(workspace, { 'a.txt': 'side\n' });
      git(workspace, 'commit', '-q', '-a', '-m', 'side');
      git(workspace, 'switch', '-q', 'main');
      write(workspace, { 'a.txt': 'main\n' });
      git(workspace, 'commit', '-q', '-a', '-m', 'main');
      expect(() => git(workspace, 'merge', '-q', 'side')).toThrow();
      const before = porcelain(workspace);
      expect(before).toEqual(['D  b.txt', 'UU a.txt']);
      await expect(userGit().stash(at(), {})).rejects.toMatchObject({ code: 'git_failed' });
      expect(porcelain(workspace)).toEqual(before);
    });

    describe('that git could not give back whole', () => {
      const ignoresCase = fs.existsSync(__filename.toUpperCase()) && fs.existsSync(__filename.toLowerCase());
      const text = (file: string) => fs.readFileSync(path.join(workspace, file), 'utf8');

      // Bug: the stash was made, and its pop brought back the other files and stopped at the folder.
      it.each(['new', 'staged', 'ignored'])('refuses a file that became a folder, and stashes nothing (its file %s)', async (state) => {
        if (state === 'ignored') fs.writeFileSync(path.join(workspace, '.git', 'info', 'exclude'), 'inner.txt\n');
        fs.rmSync(path.join(workspace, 'a.txt'));
        write(workspace, { 'a.txt/inner.txt': 'mine\n', 'b.txt': 'B\n' });
        if (state === 'staged') git(workspace, 'add', '-A');
        const before = porcelain(workspace);
        await expect(userGit().stash(at(), {})).rejects.toMatchObject({ code: 'refused', message: expect.stringMatching(/^Nothing was stashed: "a\.txt" .*folder.*[Cc]ommit/) });
        expect(porcelain(workspace)).toEqual(before);
        expect([text('a.txt/inner.txt'), text('b.txt')]).toEqual(['mine\n', 'B\n']);
        expect(git(workspace, 'stash', 'list')).toBe('');
      });

      it('still stashes a submodule taken out of the index, whose folder stays', async () => {
        repo(path.join(workspace, 'sub'), { 'f.txt': '1\n' });
        git(workspace, 'add', 'sub');
        git(workspace, 'commit', '-q', '-m', 'sub');
        git(workspace, 'rm', '-q', '--cached', 'sub');
        write(workspace, { 'b.txt': 'B\n' });
        const { stash } = await userGit().stash(at(), {});
        await userGit().stashPop(at(), { stash: stash!.sha });
        expect([text('b.txt'), text('sub/f.txt')]).toEqual(['B\n', '1\n']);
      });

      // Bug: git made the stash, failed on the ignored file, and left the changes in place and staged.
      it('refuses an ignored file in place of the folder of a deleted one', async () => {
        write(workspace, { 'dist/x.txt': 'x\n' });
        git(workspace, 'add', '-A');
        git(workspace, 'commit', '-q', '-m', 'dist');
        fs.writeFileSync(path.join(workspace, '.git', 'info', 'exclude'), 'dist\n');
        fs.rmSync(path.join(workspace, 'dist'), { recursive: true });
        write(workspace, { dist: 'mine\n', 'a.txt': 'A\n' });
        const before = porcelain(workspace);
        await expect(userGit().stash(at(), {})).rejects.toMatchObject({ code: 'refused', message: expect.stringMatching(/^Nothing was stashed: "dist" /) });
        expect(porcelain(workspace)).toEqual(before);
        expect(text('dist')).toBe('mine\n');
        expect(git(workspace, 'stash', 'list')).toBe('');
      });

      // Bug: git made the stash, then failed and left everything in place, and each try left another stash.
      it.skipIf(!ignoresCase)('refuses a rename to other letters', async () => {
        git(workspace, 'mv', 'b.txt', 'B.txt');
        write(workspace, { 'B.txt': 'mine\n' });
        const before = porcelain(workspace);
        await expect(userGit().stash(at(), {})).rejects.toMatchObject({ code: 'refused', message: expect.stringContaining('"B.txt"') });
        expect(porcelain(workspace)).toEqual(before);
        expect(text('B.txt')).toBe('mine\n');
        expect(git(workspace, 'stash', 'list')).toBe('');
      });
    });

    describe('a pop that cannot bring everything back', () => {
      const text = (file: string) => fs.readFileSync(path.join(workspace, file), 'utf8');

      /** The pop is refused naming `named` and the stash, which stays; nothing else moved. */
      async function refuses(sha: string, named: string): Promise<void> {
        const before = porcelain(workspace);
        const refusal = await userGit().stashPop(at(), { stash: sha }).then(() => undefined, (error: unknown) => error);
        expect(refusal).toMatchObject({ code: 'refused' });
        const { message } = refusal as Error;
        expect(message).toMatch(/^Nothing was brought back: /);
        for (const said of [`"${named}"`, 'safe', 'stash@{0}', sha.slice(0, 12)]) expect(message).toContain(said);
        expect(porcelain(workspace)).toEqual(before);
        expect(git(workspace, 'stash', 'list', '--format=%H').trim()).toBe(sha);
      }

      // Made by hand or by an earlier version, such a stash still exists.
      it('refuses a stash of a file that became a folder, then gives it back once the file is away', async () => {
        fs.rmSync(path.join(workspace, 'a.txt'));
        write(workspace, { 'a.txt/inner.txt': 'mine\n', 'b.txt': 'B\n' });
        git(workspace, 'stash', 'push', '-q', '--include-untracked');
        const sha = git(workspace, 'rev-parse', 'stash@{0}').trim();
        await refuses(sha, 'a.txt');
        git(workspace, 'rm', '-q', 'a.txt');
        git(workspace, 'commit', '-q', '-m', 'away');
        await userGit().stashPop(at(), { stash: sha });
        expect([text('a.txt/inner.txt'), text('b.txt')]).toEqual(['mine\n', 'B\n']);
      });

      // Bug: the edits to b.txt came back, the new file did not.
      it.each(['new', 'committed', 'a folder'])('refuses where something else is at a new file of the stash (%s)', async (what) => {
        write(workspace, { 'b.txt': 'B\n', 'n.txt': 'mine\n' });
        const { stash } = await userGit().stash(at(), {});
        write(workspace, what === 'a folder' ? { 'n.txt/other.txt': 'other\n' } : { 'n.txt': 'other\n' });
        if (what === 'committed') { git(workspace, 'add', '-A'); git(workspace, 'commit', '-q', '-m', 'n'); }
        await refuses(stash!.sha, what === 'a folder' ? 'n.txt/other.txt' : 'n.txt');
        expect(text('b.txt')).toBe('b\n');
      });

      // Bug: git refused the edited file and brought the new one back all the same.
      it('refuses where a file of the stash was edited again, with a new file in it', async () => {
        write(workspace, { 'b.txt': 'B\n', 'n.txt': 'mine\n' });
        const { stash } = await userGit().stash(at(), {});
        write(workspace, { 'b.txt': 'later\n' });
        await refuses(stash!.sha, 'b.txt');
        expect(text('b.txt')).toBe('later\n');
      });

      it('refuses where a staged new file of the stash is there again', async () => {
        write(workspace, { 'm.txt': 'm\n', 'n.txt': 'mine\n' });
        git(workspace, 'add', 'm.txt');
        const { stash } = await userGit().stash(at(), {});
        write(workspace, { 'm.txt': 'other\n' });
        await refuses(stash!.sha, 'm.txt');
      });

      // Bug: git takes an ignored file for one nobody wants, and the stash's was written over it.
      it.each(['a staged new file', 'a file taken out of git since', 'a folder'])('refuses where an ignored file is in the way of %s', async (what) => {
        const [file, mine] = what === 'a folder' ? ['n.txt', 'n.txt/keep.txt'] : what === 'a staged new file' ? ['n.txt', 'n.txt'] : ['b.txt', 'b.txt'];
        write(workspace, { 'a.txt': 'A\n', [file]: 'stashed\n' });
        git(workspace, 'add', '-A');
        const { stash } = await userGit().stash(at(), {});
        if (file === 'b.txt') { git(workspace, 'rm', '-q', '--cached', file); git(workspace, 'commit', '-q', '-m', 'untrack'); }
        fs.writeFileSync(path.join(workspace, '.git', 'info', 'exclude'), `${file}\n`);
        write(workspace, { [mine]: 'mine\n' });
        await refuses(stash!.sha, mine);
        expect([text(mine), text('a.txt')]).toEqual(['mine\n', 'a\n']);
      });

      // Bug: git refused the edited file under its new name and brought the new one back all the same.
      it('refuses where a file of the stash was renamed and edited since, with a new file in it', async () => {
        const lines = 'one\ntwo\nthree\nfour\nfive\n';
        write(workspace, { 'b.txt': lines });
        git(workspace, 'commit', '-q', '-am', 'lines');
        write(workspace, { 'b.txt': `${lines}six\n`, 'n.txt': 'mine\n' });
        const { stash } = await userGit().stash(at(), {});
        git(workspace, 'mv', 'b.txt', 'c.txt');
        git(workspace, 'commit', '-q', '-m', 'renamed');
        write(workspace, { 'c.txt': 'later\n' });
        await refuses(stash!.sha, 'c.txt');
        expect(text('c.txt')).toBe('later\n');
      });

      it('gives back some of the files beside another that is staged and edited still', async () => {
        write(workspace, { 'a.txt': 'staged\n', 'n.txt': 'mine\n' });
        git(workspace, 'add', 'a.txt');
        write(workspace, { 'a.txt': 'edited\n' });
        const { stash } = await userGit().stash(at(), { paths: ['n.txt'] });
        await userGit().stashPop(at(), { stash: stash!.sha });
        expect(porcelain(workspace)).toEqual(['?? n.txt', 'MM a.txt'].sort());
        expect([text('a.txt'), text('n.txt')]).toEqual(['edited\n', 'mine\n']);
      });

      // Bug: the stash was found by its place in the list, where the other one stood by then.
      it('gives back the stash asked for when another window stashes meanwhile', async () => {
        write(workspace, { 'b.txt': 'mine\n' });
        const { stash } = await userGit().stash(at(), {});
        let other = '';
        const exec: GitExecFn = async (file, args, opts) => {
          if (other === '' && args[0] === 'diff') {
            write(workspace, { 'a.txt': 'other\n' });
            git(workspace, 'stash', 'push', '-q');
            other = git(workspace, 'rev-parse', 'stash@{0}').trim();
          }
          return defaultExecFile(file, args, opts);
        };
        await createUserGit({ ...deps(), exec }).stashPop(at(), { stash: stash!.sha });
        expect([text('a.txt'), text('b.txt')]).toEqual(['a\n', 'mine\n']);
        expect(git(workspace, 'stash', 'list', '--format=%H').trim()).toBe(other);
      });

      it('gives back a new file in place of a folder', async () => {
        write(workspace, { 'dir/a.ts': 'a\n' });
        git(workspace, 'add', '-A');
        git(workspace, 'commit', '-q', '-m', 'dir');
        fs.rmSync(path.join(workspace, 'dir'), { recursive: true });
        write(workspace, { dir: 'mine\n' });
        const { stash } = await userGit().stash(at(), {});
        await userGit().stashPop(at(), { stash: stash!.sha });
        expect(text('dir')).toBe('mine\n');
      });

      it.each([false, true])('says which file is in a conflict, and that the stash is kept (something staged: %j)', async (staged) => {
        write(workspace, { 'b.txt': 'mine\n' });
        const { stash } = await userGit().stash(at(), {});
        write(workspace, { 'b.txt': 'theirs\n' });
        git(workspace, 'commit', '-q', '-am', 'theirs');
        if (staged) { write(workspace, { 'a.txt': 'A\n' }); git(workspace, 'add', 'a.txt'); }
        const refusal = await userGit().stashPop(at(), { stash: stash!.sha }).then(() => undefined, (error: unknown) => error);
        expect(refusal).toMatchObject({ code: 'git_failed' });
        for (const said of ['b.txt', 'conflict', 'safe', 'stash@{0}', stash!.sha.slice(0, 12)]) expect((refusal as Error).message).toContain(said);
        expect(git(workspace, 'stash', 'list', '--format=%H').trim()).toBe(stash!.sha);
      });

      it('names the stash after git\'s own words where git refuses it', async () => {
        write(workspace, { 'b.txt': 'mine\n' });
        const { stash } = await userGit().stash(at(), {});
        write(workspace, { 'b.txt': 'later\n' });
        await expect(userGit().stashPop(at(), { stash: stash!.sha })).rejects.toMatchObject({ code: 'git_failed', message: expect.stringMatching(/b\.txt[^]*safe[^]*stash@\{0\}/) });
        expect(text('b.txt')).toBe('later\n');
      });
    });

    it('refuses a stash with nothing to stash', async () => {
      await expect(userGit().stash(at(), {})).rejects.toMatchObject({ code: 'refused' });
    });

    it('drops a stash by name, and answers stale for one that is gone', async () => {
      write(workspace, { 'a.txt': 'A\n' });
      const { stash } = await userGit().stash(at(), {});
      await userGit().stashDrop(at(), { stash: stash!.sha });
      expect(git(workspace, 'stash', 'list')).toBe('');
      await expect(userGit().stashPop(at(), { stash: stash!.sha })).rejects.toMatchObject({ code: 'stale' });
    });
  });

  describe('fetch, pull and push to the tracking remote (G3, G5)', () => {
    let remote: string;
    let other: string;

    beforeEach(() => {
      remote = path.join(tmp, 'remote.git');
      git(tmp, 'init', '-q', '--bare', '-b', 'main', remote);
      git(workspace, 'remote', 'add', 'origin', remote);
      git(workspace, 'push', '-q', '-u', 'origin', 'main');
      other = path.join(tmp, 'other');
      git(tmp, 'clone', '-q', remote, other);
      configure(other);
    });

    it('pushes the checked-out branch to its tracking branch', async () => {
      write(workspace, { 'a.txt': 'A\n' });
      git(workspace, 'commit', '-q', '-am', 'to push');
      const answer = await userGit().push(at(), { confirm: { remote: 'origin', branch: 'main' } });
      expect(git(remote, 'rev-parse', 'main').trim()).toBe(head(workspace));
      expect(answer.repo).toMatchObject({ upstream: 'origin/main', ahead: 0, behind: 0 });
    });

    it('fetches, then pulls what another clone pushed', async () => {
      write(other, { 'b.txt': 'from other\n' });
      git(other, 'commit', '-q', '-am', 'other work');
      git(other, 'push', '-q');
      const fetched = await userGit().fetch(at());
      expect(fetched.repo).toMatchObject({ behind: 1 });
      await userGit().pull(at(), { confirm: { remote: 'origin', branch: 'main' } });
      expect(head(workspace)).toBe(head(other));
    });

    it('refuses a push or pull whose confirmation names another remote or branch', async () => {
      await expect(userGit().push(at(), { confirm: { remote: 'upstream', branch: 'main' } }))
        .rejects.toMatchObject({ code: 'confirm_stale', detail: { difference: { field: 'remote', shown: 'upstream', now: 'origin' } } });
      await expect(userGit().pull(at(), { confirm: { remote: 'origin', branch: 'release' } }))
        .rejects.toMatchObject({ code: 'confirm_stale', detail: { difference: { field: 'branch', shown: 'release', now: 'main' } } });
    });

    it('answers git_failed for a push the remote rejects, never forcing it', async () => {
      write(other, { 'b.txt': 'from other\n' });
      git(other, 'commit', '-q', '-am', 'other work');
      git(other, 'push', '-q');
      write(workspace, { 'a.txt': 'A\n' });
      git(workspace, 'commit', '-q', '-am', 'diverged');
      await expect(userGit().push(at(), { confirm: { remote: 'origin', branch: 'main' } })).rejects.toMatchObject({ code: 'git_failed' });
      expect(git(remote, 'rev-parse', 'main').trim()).toBe(head(other));
    });

    it('records a pull on a live run\'s landing branch', async () => {
      runs = [{ workspace, sessionId: 's1', runId: 'r1', repo: '.', branch: 'main', live: true, unmerged: false }];
      await userGit().pull(at(), { confirm: { remote: 'origin', branch: 'main' } });
      expect(recorded.map((r) => r.text)).toEqual(['You pulled from origin/main on main.']);
    });

    it('refuses a pull on a branch with no tracking remote', async () => {
      git(workspace, 'switch', '-q', '-c', 'local-only');
      await expect(userGit().pull(at(), { confirm: { remote: 'origin', branch: 'local-only' } })).rejects.toMatchObject({ code: 'refused' });
    });
  });

  describe('several repositories', () => {
    it('acts on the repository named, and names it in the timeline line', async () => {
      fs.rmSync(workspace, { recursive: true, force: true });
      repo(path.join(workspace, 'api'), { 'a.txt': 'a\n' });
      repo(path.join(workspace, 'web'), { 'w.txt': 'w\n' });
      runs = [{ workspace, sessionId: 's1', runId: 'r1', repo: 'api', branch: 'main', live: true, unmerged: false }];
      write(path.join(workspace, 'api'), { 'a.txt': 'A\n' });
      await userGit().stage({ workspace, repo: 'api' }, { paths: ['a.txt'] });
      await userGit().commit({ workspace, repo: 'api' }, { message: 'api work' });
      expect(git(path.join(workspace, 'api'), 'log', '-1', '--format=%s').trim()).toBe('api work');
      expect(recorded.map((r) => r.text)).toEqual(['You committed "api work" on main in api.']);
      await expect(userGit().commit({ workspace }, { message: 'x' })).rejects.toMatchObject({ code: 'refused' });
    });
  });
});

describe.skipIf(!hasGit)('Merge all preflight (ADR-0062 G8)', () => {
  let tmp: string;
  let workspace: string;
  let run: IsolationRun;
  const session = 'sess-pre';
  const reader = createWorkspaceReader({ config: { workspaceRepos: [] } });
  const isolation = createWorktreeIsolation({
    config: { worktreeIsolation: true, worktreeSetupCommand: undefined, workspaceRepos: [], worktreeLinks: [] },
    resolvePath: async () => process.env.PATH ?? '',
  });
  const task = createTask({ id: 't1', order: 1, title: 'Task 1', prompt: 'x' });

  beforeEach(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-preflight-')));
    workspace = path.join(tmp, 'ws');
    repo(workspace, { 'README.md': '# Run\n', 'src/a.ts': 'a\n', 'src/b.ts': 'b\n' });
    run = await isolation.startRun(workspace);
    const one = await isolation.prepare(task, run);
    write(one.cwd, { 'src/a.ts': 'from the run\n', 'src/new.ts': 'new\n' });
    expect(await isolation.integrate(task, run)).toBe('merged');
    saveSession({ tasks: [task], runners: ['claude-code'], status: 'approved', isolation: { run, resolvers: {} } } as unknown as LegacyPlanState, 'goal', workspace, session);
  });

  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const incoming = () => git(workspace, 'diff', '--name-only', run.repos[0].baseRef, run.repos[0].integrationBranch).split('\n').filter(Boolean).sort();

  it('names the uncommitted files the merge would bring in, an untracked one included', async () => {
    write(workspace, { 'src/a.ts': 'mine\n', 'src/new.ts': 'mine too\n', 'README.md': 'mine\n' });
    expect(incoming()).toEqual(['src/a.ts', 'src/new.ts']);
    expect(await reader.mergePreflight(workspace, session)).toEqual({
      runId: run.id,
      repos: [{ repo: '.', branch: 'main', overlap: ['src/a.ts', 'src/new.ts'], otherDirty: true }],
      stashMessage: `ordewell: before Merge all of ${run.id}`,
    });
  });

  it('after a stash of the overlap alone, leaves the rest as the person had it', async () => {
    write(workspace, { 'src/a.ts': 'mine\n', 'src/b.ts': 'mine\n' });
    const before = await reader.mergePreflight(workspace, session);
    expect(before.repos[0]).toMatchObject({ overlap: ['src/a.ts'], otherDirty: true });
    const userGit = createUserGit({ reader, landingRuns: () => [], record: () => undefined });
    await userGit.stash({ workspace }, { paths: before.repos[0].overlap, message: before.stashMessage });
    // Saving the session left Ordewell's own state untracked beside the person's change.
    expect(porcelain(workspace).filter((line) => !line.includes('.ordewell/'))).toEqual([' M src/b.ts']);
    expect(git(workspace, 'stash', 'list', '--format=%gs')).toContain(before.stashMessage);
    expect((await reader.mergePreflight(workspace, session)).repos[0]).toMatchObject({ overlap: [], otherDirty: true });
  });

  it('answers a clean checkout with nothing in the way', async () => {
    expect((await reader.mergePreflight(workspace, session)).repos).toEqual([{ repo: '.', branch: 'main', overlap: [], otherDirty: false }]);
  });

  it('names what is checked out in place of the branch the run lands on', async () => {
    git(workspace, 'checkout', '-q', '-b', 'other');
    expect((await reader.mergePreflight(workspace, session)).repos[0]).toMatchObject({ branch: 'main', checkedOut: 'other' });
    git(workspace, 'checkout', '-q', '--detach');
    expect((await reader.mergePreflight(workspace, session)).repos[0]).toMatchObject({ branch: 'main', checkedOut: null });
    git(workspace, 'checkout', '-q', 'main');
    expect((await reader.mergePreflight(workspace, session)).repos[0]).not.toHaveProperty('checkedOut');
  });

  it('answers gone for a session with no run', async () => {
    saveSession({ tasks: [task], runners: ['claude-code'], status: 'approved' } as unknown as LegacyPlanState, 'goal', workspace, 'sess-none');
    await expect(reader.mergePreflight(workspace, 'sess-none')).rejects.toMatchObject({ code: 'gone' });
  });
});
