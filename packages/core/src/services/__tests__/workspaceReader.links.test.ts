import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileTreeEntry } from '../../daemonContract';
import type { IsolationRun } from '../../interfaces/IWorktreeIsolation';
import type { LegacyPlanState } from '../../models/Task';
import { saveSession } from '../../utils/sessionStore';
import type { LandingRun } from '../landingInterlock';
import { createUserGit } from '../userGitActions';
import { createWorkspaceReader } from '../workspaceReader';

/**
 * What each kind of link is, to a person's surfaces (ADR-0064 R3): the
 * daemon follows it and says where it leads, so no surface guesses.
 */

// Swaps a file for a link in the moment between the reader's check and its open.
const hook = vi.hoisted(() => ({ beforeOpen: undefined as ((file: string) => void) | undefined }));
vi.mock('fs', async (original) => {
  const real = await original<typeof import('fs')>();
  const openSync = ((file: fs.PathLike, ...rest: [fs.OpenMode?, fs.Mode?]) => {
    hook.beforeOpen?.(String(file));
    return real.openSync(file, ...(rest as [fs.OpenMode]));
  }) as typeof real.openSync;
  return { ...real, openSync, default: { ...real, openSync } };
});

function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX']) delete env[key];
  return env;
}
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: cleanEnv(), encoding: 'utf8' });
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

function repo(root: string, files: Record<string, string>): void {
  fs.mkdirSync(root, { recursive: true });
  git(root, 'init', '-q', '-b', 'main');
  for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@example.com'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false'], ['core.symlinks', 'true']]) git(root, 'config', key, value);
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  }
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'initial');
}

/** Whether this machine lets a user make links: Windows does only with its developer mode or as an administrator. */
const canLink = (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-canlink-'));
  try {
    fs.symlinkSync('nothing', path.join(dir, 'link'), 'file');
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})();

/** Whether this disk finds a file by its name in another case, as macOS and Windows do. */
const anyCase = (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-anycase-'));
  try {
    fs.writeFileSync(path.join(dir, 'name'), '');
    return fs.existsSync(path.join(dir, 'NAME'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})();

const reader = createWorkspaceReader({ config: { workspaceRepos: [] } });
const entry = (entries: FileTreeEntry[], name: string) => entries.find((e) => e.name === name);

/** A link's text as git stores it. */
const linkText = (file: string) => fs.readlinkSync(file).split(path.sep).join('/');

let tmp: string;
let parent: string;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-links-')));
  parent = path.join(tmp, 'parent');
  repo(path.join(parent, 'guide'), { 'AGENTS.md': '# Guide\n', 'docs/a.md': 'a\n' });
  repo(path.join(parent, 'web'), { 'y.txt': 'y\n' });
  fs.writeFileSync(path.join(tmp, 'secret.txt'), 'outside\n');
});
afterEach(() => {
  hook.beforeOpen = undefined;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe.skipIf(!canLink)('links in a workspace folder that is no repository', () => {
  const folder = () => ({ workspace: parent, repo: '.' });

  it('says a link to a file of a repository below it leads there, as the owner\'s AGENTS.md does', async () => {
    fs.symlinkSync(path.join('guide', 'AGENTS.md'), path.join(parent, 'AGENTS.md'));
    fs.symlinkSync('AGENTS.md', path.join(parent, 'CLAUDE.md'));
    const { entries } = await reader.tree(folder(), '');
    expect(entry(entries, 'AGENTS.md')).toMatchObject({ kind: 'symlink', link: { to: 'file', repo: 'guide', path: 'AGENTS.md' } });
    expect(entry(entries, 'CLAUDE.md')).toMatchObject({ kind: 'symlink', link: { to: 'file', repo: 'guide', path: 'AGENTS.md', text: 'AGENTS.md' } });
    expect(await reader.content(folder(), 'CLAUDE.md')).toMatchObject({ kind: 'text', text: '# Guide\n' });
  });

  it('names the repository of a link to a folder, and of a link to a repository', async () => {
    fs.symlinkSync(path.join(parent, 'guide', 'docs'), path.join(parent, 'manual'), 'junction');
    fs.symlinkSync(path.join(parent, 'web'), path.join(parent, 'site'), 'junction');
    fs.mkdirSync(path.join(parent, 'plain'));
    fs.symlinkSync(path.join(parent, 'plain'), path.join(parent, 'loose'), 'junction');
    const { entries } = await reader.tree(folder(), '');
    expect(entry(entries, 'manual')?.link).toMatchObject({ to: 'directory', repo: 'guide', path: 'docs' });
    expect(entry(entries, 'site')?.link).toMatchObject({ to: 'directory', repo: 'web', path: '' });
    expect(entry(entries, 'loose')?.link).toMatchObject({ to: 'directory', repo: '.', path: 'plain' });
  });

  it('says in one sentence why a link is not followed', async () => {
    fs.symlinkSync('../secret.txt', path.join(parent, 'out.txt'));
    fs.symlinkSync('guide/.git/config', path.join(parent, 'config'));
    fs.symlinkSync('old.md', path.join(parent, 'gone.md'));
    fs.symlinkSync('loop', path.join(parent, 'loop'));
    const { entries } = await reader.tree(folder(), '');
    const text = (name: string) => linkText(path.join(parent, name));
    const why = {
      'out.txt': ['outside', 'path_refused', `out.txt is a link that leads out of the workspace, to ${text('out.txt')}, so it is not opened.`],
      config: ['refused', 'path_refused', `config is a link to ${text('config')}, which Ordewell does not show.`],
      'gone.md': ['missing', 'path_not_found', 'gone.md is a link that leads nowhere: there is nothing at old.md.'],
      loop: ['missing', 'path_not_found', 'loop is a link that leads nowhere: there is nothing at loop.'],
    } as const;
    for (const [name, [to, code, sentence]] of Object.entries(why)) {
      expect(entry(entries, name)?.link).toEqual({ to, text: text(name), why: sentence });
      await expect(reader.content(folder(), name)).rejects.toMatchObject({ code, message: sentence, link: { to } });
      await expect(reader.bytes(folder(), name)).rejects.toMatchObject({ code, message: sentence });
    }
  });

  it('finds a link by its name and says where it leads, and searches the text of its file once', async () => {
    fs.symlinkSync('guide/AGENTS.md', path.join(parent, 'CLAUDE.md'));
    fs.symlinkSync('../secret.txt', path.join(parent, 'out.txt'));
    fs.symlinkSync('AGENTS.md', path.join(parent, 'guide', 'GEMINI.md'));
    const names = await reader.find(folder(), { query: 'CLAUDE' });
    expect(names.matches).toEqual([{ path: 'CLAUDE.md', link: { to: 'file', text: 'guide/AGENTS.md', repo: 'guide', path: 'AGENTS.md' } }]);
    expect((await reader.find(folder(), { query: 'GEMINI' })).matches).toMatchObject([{ path: 'guide/GEMINI.md', link: { to: 'file', repo: 'guide', path: 'AGENTS.md' } }]);
    expect((await reader.find(folder(), { query: '# Guide', text: true })).matches.map((m) => m.path)).toEqual(['guide/AGENTS.md']);
    expect((await reader.find(folder(), { query: 'outside', text: true })).matches).toEqual([]);
  });

  it('saves through a link into its file, on that file\'s repository, and the link stays one', async () => {
    fs.symlinkSync('guide/AGENTS.md', path.join(parent, 'CLAUDE.md'));
    const said: string[] = [];
    const run: LandingRun = { workspace: parent, sessionId: 's1', runId: 'r1', repo: 'guide', branch: 'main', live: true, unmerged: false };
    const userGit = createUserGit({ reader, landingRuns: ({ repo: asked }) => (asked === 'guide' ? [run] : []), record: (_workspace, _held, text) => said.push(text) });
    await userGit.save(folder(), { path: 'CLAUDE.md', baseHash: sha256('# Guide\n'), text: '# New\n' });
    expect(fs.lstatSync(path.join(parent, 'CLAUDE.md')).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(parent, 'guide', 'AGENTS.md'), 'utf8')).toBe('# New\n');
    expect(await reader.status({ workspace: parent, repo: 'guide' })).toMatchObject({ unstaged: [{ path: 'AGENTS.md', status: 'M' }], untracked: [] });
    expect(said).toEqual(['You saved AGENTS.md on main in guide.']);
  });

  it('never makes the file a link to nowhere names, inside the workspace or out of it', async () => {
    fs.symlinkSync('../new.txt', path.join(parent, 'out.txt'));
    const userGit = createUserGit({ reader, landingRuns: () => [], record: () => undefined });
    await expect(userGit.save(folder(), { path: 'out.txt', baseHash: null, text: 'x' })).rejects.toMatchObject({ code: 'path_refused' });
    expect(fs.existsSync(path.join(tmp, 'new.txt'))).toBe(false);
  });
});

describe.skipIf(!canLink)('a link swapped between the check and the open', () => {
  const swapped = path.join('guide', 'AGENTS.md');
  const folder = () => ({ workspace: parent, repo: '.' });
  const once = (swap: () => void) => { hook.beforeOpen = (file) => { if (!file.endsWith('AGENTS.md')) return; hook.beforeOpen = undefined; swap(); }; };
  const toFile = () => { fs.rmSync(path.join(parent, swapped)); fs.symlinkSync(path.join(tmp, 'AGENTS.md'), path.join(parent, swapped)); };
  const toFolder = () => { fs.renameSync(path.join(parent, 'guide'), path.join(parent, 'moved')); fs.symlinkSync(tmp, path.join(parent, 'guide'), 'junction'); };

  beforeEach(() => fs.writeFileSync(path.join(tmp, 'AGENTS.md'), 'outside\n'));

  it.each([['the file', toFile], ['a folder above it', toFolder]])('reads nothing outside when %s is swapped', async (_what, swap) => {
    once(swap);
    await expect(reader.content(folder(), 'guide/AGENTS.md')).rejects.toMatchObject({ code: 'path_refused' });
  });

  it.each([['the file', toFile], ['a folder above it', toFolder]])('writes nothing outside when %s is swapped', async (_what, swap) => {
    const userGit = createUserGit({ reader, landingRuns: () => [], record: () => undefined });
    once(swap);
    await expect(userGit.save(folder(), { path: 'guide/AGENTS.md', baseHash: sha256('# Guide\n'), text: 'x' })).rejects.toMatchObject({ code: 'path_refused' });
    expect(fs.readFileSync(path.join(tmp, 'AGENTS.md'), 'utf8')).toBe('outside\n');
  });

  it('leaves no new file outside when the folder it was to be made in is swapped', async () => {
    const userGit = createUserGit({ reader, landingRuns: () => [], record: () => undefined });
    hook.beforeOpen = (file) => { if (!file.endsWith('new.md')) return; hook.beforeOpen = undefined; toFolder(); };
    await expect(userGit.save(folder(), { path: 'guide/new.md', baseHash: null, text: 'x' })).rejects.toMatchObject({ code: 'path_refused' });
    expect(fs.existsSync(path.join(tmp, 'new.md'))).toBe(false);
  });

  it('keeps a file that was already outside under the new file\'s name', async () => {
    fs.writeFileSync(path.join(tmp, 'new.md'), 'theirs\n');
    const userGit = createUserGit({ reader, landingRuns: () => [], record: () => undefined });
    hook.beforeOpen = (file) => { if (!file.endsWith('new.md')) return; hook.beforeOpen = undefined; toFolder(); };
    await expect(userGit.save(folder(), { path: 'guide/new.md', baseHash: null, text: 'x' })).rejects.toThrow();
    expect(fs.readFileSync(path.join(tmp, 'new.md'), 'utf8')).toBe('theirs\n');
  });
});

describe('a name spelled in another case', () => {
  const guide = () => ({ workspace: parent, repo: 'guide' });

  it.each(['.GIT/config', '.Git/config', 'docs/.GIT/config', '.ORDEWELL/sessions/s.json'])('refuses %s, as it does the usual spelling', async (file) => {
    await expect(reader.content(guide(), file)).rejects.toMatchObject({ code: 'path_refused' });
  });

  it.skipIf(!canLink || !anyCase)('never follows a link into git\'s folder or Ordewell\'s state, to read or to save', async () => {
    const root = path.join(parent, 'guide');
    const config = fs.readFileSync(path.join(root, '.git', 'config'), 'utf8');
    fs.mkdirSync(path.join(root, '.ordewell', 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(root, '.ordewell', 'sessions', 's.json'), '{}');
    fs.symlinkSync('.GIT/config', path.join(root, 'notes.txt'));
    fs.symlinkSync('.ORDEWELL/sessions/s.json', path.join(root, 'state.txt'));
    const userGit = createUserGit({ reader, landingRuns: () => [], record: () => undefined });
    const { entries } = await reader.tree(guide(), '');
    for (const [name, text] of [['notes.txt', config], ['state.txt', '{}']]) {
      expect(entry(entries, name)?.link).toMatchObject({ to: 'refused' });
      await expect(reader.content(guide(), name)).rejects.toMatchObject({ code: 'path_refused' });
      await expect(userGit.save(guide(), { path: name, baseHash: sha256(text), text: 'x' })).rejects.toMatchObject({ code: 'path_refused' });
    }
    expect(fs.readFileSync(path.join(root, '.git', 'config'), 'utf8')).toBe(config);
  });

  it.skipIf(!canLink || !anyCase)('names a link\'s file, folder and repository as the disk spells them', async () => {
    fs.symlinkSync('agents.md', path.join(parent, 'guide', 'CLAUDE.md'));
    fs.symlinkSync('DOCS', path.join(parent, 'guide', 'manual'), 'dir');
    fs.symlinkSync('GUIDE/agents.md', path.join(parent, 'up.md'));
    const { entries } = await reader.tree(guide(), '');
    expect(entry(entries, 'CLAUDE.md')?.link).toMatchObject({ to: 'file', repo: 'guide', path: 'AGENTS.md', text: 'agents.md' });
    expect(entry(entries, 'manual')?.link).toMatchObject({ to: 'directory', repo: 'guide', path: 'docs' });
    const folder = { workspace: parent, repo: '.' };
    expect(entry((await reader.tree(folder, '')).entries, 'up.md')?.link).toMatchObject({ to: 'file', repo: 'guide', path: 'AGENTS.md' });

    const said: string[] = [];
    const run: LandingRun = { workspace: parent, sessionId: 's1', runId: 'r1', repo: 'guide', branch: 'main', live: true, unmerged: false };
    const userGit = createUserGit({ reader, landingRuns: ({ repo: asked }) => (asked === 'guide' ? [run] : []), record: (_workspace, _held, text) => said.push(text) });
    await userGit.save(folder, { path: 'up.md', baseHash: sha256('# Guide\n'), text: '# New\n' });
    expect(said).toEqual(['You saved AGENTS.md on main in guide.']);
  });
});

describe.skipIf(!canLink)('links of one repository', () => {
  const guide = () => ({ workspace: parent, repo: 'guide' });

  it('leads to another repository of the workspace, whose own read then judges it', async () => {
    fs.symlinkSync('../web/y.txt', path.join(parent, 'guide', 'shared.txt'));
    expect(entry((await reader.tree(guide(), '')).entries, 'shared.txt')?.link).toMatchObject({ to: 'file', repo: 'web', path: 'y.txt' });
    await expect(reader.content(guide(), 'shared.txt')).rejects.toMatchObject({
      code: 'path_refused', message: 'shared.txt is a link to a file of another repository, web/y.txt: open it there.',
    });
  });

  it('discards an untracked link, never the file it leads to', async () => {
    fs.symlinkSync('AGENTS.md', path.join(parent, 'guide', 'CLAUDE.md'));
    const userGit = createUserGit({ reader, landingRuns: () => [], record: () => undefined });
    await userGit.discard(guide(), { paths: ['CLAUDE.md'], confirm: { files: ['CLAUDE.md'] } });
    expect(fs.readdirSync(path.join(parent, 'guide')).sort()).toEqual(['.git', 'AGENTS.md', 'docs']);
  });
});

describe.skipIf(!canLink)('links of a run\'s scopes', () => {
  const at = (scope: 'integration' | 'task') => ({ workspace: path.join(parent, 'guide'), repo: '.', scope, sessionId: 'sess-links', ...(scope === 'task' ? { taskId: 't1' } : {}) });

  // Written as the isolation writes it, by hand: a branch with a worktree, and links that answer differently there than in the checkout.
  beforeEach(() => {
    const workspace = path.join(parent, 'guide');
    const base = git(workspace, 'rev-parse', 'HEAD').trim();
    const worktree = path.join(workspace, '.ordewell', 'worktrees', 'r1', 't1');
    git(workspace, 'worktree', 'add', '-q', '-b', 'ordewell/r1/t1', worktree);
    fs.writeFileSync(path.join(worktree, 'AGENTS.md'), '# Task version\n');
    fs.symlinkSync('AGENTS.md', path.join(worktree, 'CLAUDE.md'));
    fs.symlinkSync('../AGENTS.md', path.join(worktree, 'docs', 'up.md'));
    fs.symlinkSync('docs', path.join(worktree, 'manual'), 'dir');
    fs.symlinkSync('manual/up.md', path.join(worktree, 'twice.md'));
    fs.symlinkSync(path.join(workspace, 'AGENTS.md'), path.join(worktree, 'checkout.md'));
    fs.symlinkSync('../../out.md', path.join(worktree, 'docs', 'out.md'));
    fs.symlinkSync('old.md', path.join(worktree, 'gone.md'));
    fs.symlinkSync('.git/config', path.join(worktree, 'config'));
    fs.symlinkSync('loop', path.join(worktree, 'loop'));
    git(worktree, 'add', '-A');
    git(worktree, 'commit', '-q', '-m', 'links');
    git(workspace, 'branch', 'ordewell/r1/integration', 'ordewell/r1/t1');
    const run = {
      id: 'r1', workspaceRoot: workspace,
      repos: [{ path: '.', root: workspace, baseRef: base, baseBranch: 'main', integrationBranch: 'ordewell/r1/integration' }],
      tasks: { t1: { taskId: 't1', branch: 'ordewell/r1/t1', status: 'active', repos: { '.': { worktree, baseRef: base, linked: [] } } } },
      ledger: [],
    } as unknown as IsolationRun;
    saveSession({ tasks: [], runners: ['claude-code'], status: 'approved', isolation: { run, resolvers: {} } } as unknown as LegacyPlanState, 'goal', workspace, 'sess-links');
  });

  it.each([['integration', 'the integration branch'], ['task', 'the task\'s worktree']] as const)('follows a link inside the %s scope alone', async (scope, where) => {
    const root = (await reader.tree(at(scope), '')).entries;
    const file = { to: 'file', repo: '.', path: 'AGENTS.md' };
    expect(entry(root, 'CLAUDE.md')?.link).toMatchObject({ ...file, text: 'AGENTS.md' });
    expect(entry(root, 'twice.md')?.link).toMatchObject(file);
    expect(entry(root, 'manual')?.link).toMatchObject({ to: 'directory', path: 'docs' });
    expect(entry(root, 'checkout.md')?.link).toMatchObject({ to: 'outside', why: expect.stringContaining(`leads out of ${where}, to `) });
    expect(entry(root, 'gone.md')?.link).toMatchObject({ to: 'missing' });
    expect(entry(root, 'loop')?.link).toMatchObject({ to: 'missing' });
    expect(entry((await reader.tree(at(scope), 'docs')).entries, 'out.md')?.link).toMatchObject({ to: scope === 'task' ? 'missing' : 'outside' });
    expect(entry(root, 'config')?.link?.to).toBe(scope === 'task' ? 'missing' : 'refused');
    for (const link of ['CLAUDE.md', 'docs/up.md', 'twice.md']) {
      expect(await reader.content(at(scope), link)).toMatchObject({ kind: 'text', text: '# Task version\n', link: { path: 'AGENTS.md' } });
    }
    for (const link of ['checkout.md', 'gone.md', 'manual', 'loop']) await expect(reader.content(at(scope), link)).rejects.toMatchObject({ link: expect.anything() });
    expect((await reader.find(at(scope), { query: 'CLAUDE' })).matches).toMatchObject([{ path: 'CLAUDE.md', link: file }]);
  });
});
