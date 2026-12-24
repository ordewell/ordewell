import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { bearerHeaderValue, createEmptyPlan, saveSession, type SessionListResponse, type WorkspacesResponse } from '@ordewell/core';
import { removeDir } from '@ordewell/core/testing';
import { createApp } from '../app';
import { OrchestratorPool } from '../pool/orchestratorPool';
import { markPhoneOrigin } from '../security/phoneOrigin';

/*
 * Where a phone may work, over the daemon's own app, pool, reader and git
 * (ADR-0088): the folders this computer has sessions in, and no other,
 * whichever route it asks.
 */

const TOKEN = 'the-daemons-token';
const PORT = 4711;

let root: string;
let project: string;
let pool: OrchestratorPool;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ordewell-phone-folders-')));
  // Where the daemon looks for projects: a folder of the home's.
  project = join(homedir(), 'projects', 'site');
  mkdirSync(project, { recursive: true });
  saveSession(createEmptyPlan(), 'An earlier goal', project, 'session-earlier');
  writeFileSync(join(project, 'notes.txt'), 'of the project');
  pool = new OrchestratorPool({ accountLimitCollectors: () => [] });
});
afterEach(async () => {
  pool.destroyAll();
  await removeDir(root);
  await removeDir(join(homedir(), 'projects'));
});

function send(method: string, path: string, body?: unknown, phone = true): Promise<Response> {
  const request = new Request(`http://127.0.0.1:${PORT}${path}`, {
    method,
    headers: { authorization: bearerHeaderValue(TOKEN), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  if (phone) markPhoneOrigin(request);
  return Promise.resolve(createApp(pool, { port: PORT, token: TOKEN, tokenFile: 'token' }).fetch(request));
}
const at = (workspace: string, rest = '') => `?workspace=${encodeURIComponent(workspace)}&repo=.${rest}`;
const save = (workspace: string, path: string, phone = true) => send('PUT', '/api/files/content', { workspace, repo: '.', path, text: 'written', baseHash: null }, phone);

describe('the files a phone reads and writes', () => {
  it('are those of a project of this computer, and of no other folder', async () => {
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, 'private.txt'), 'of the user');

    expect((await send('GET', `/api/files/content${at(elsewhere, '&path=private.txt')}`)).status).toBe(403);
    expect((await send('GET', `/api/files/tree${at(elsewhere)}`)).status).toBe(403);
    expect((await save(elsewhere, 'new.txt')).status).toBe(403);
    expect(existsSync(join(elsewhere, 'new.txt'))).toBe(false);

    expect(await (await send('GET', `/api/files/content${at(project, '&path=notes.txt')}`)).json()).toMatchObject({ text: 'of the project' });
    expect((await save(project, 'new.txt')).status).toBe(200);
    expect(readFileSync(join(project, 'new.txt'), 'utf8')).toBe('written');
  });

  // The names a phone could give a folder it may not have, or a project it is not named by.
  it('are refused in any other folder, by whatever name, in a query or a body', async () => {
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(join(elsewhere, '.git'), { recursive: true });
    mkdirSync(join(project, 'src'));
    const link = join(root, 'link');
    symlinkSync(elsewhere, link, 'junction');
    const names = [
      elsewhere, link, join(project, 'src'), `${project}/../..`, `${project}/../site`, `${project}/`, join(homedir(), 'projects'), homedir(), join(homedir(), '.ordewell'), join(project, '.ordewell'),
      root, '/', 'projects/site', '.', '', `file://${project}`,
      ...(process.platform === 'linux' ? [] : [project.toUpperCase()]),
    ];
    for (const workspace of names) {
      for (const path of [`/api/files/tree${at(workspace)}`, `/api/files/find${at(workspace, '&query=x')}`, `/api/git/repos${at(workspace)}`, `/api/git/log${at(workspace)}`,
        `/api/files/tree${at(project)}&workspace=${encodeURIComponent(workspace)}`, `/api/sessions${at(workspace)}`, `/api/skills${at(workspace)}`, `/api/workspaces/leftovers${at(workspace)}`]) {
        expect((await send('GET', path)).status, path).toBe(403);
      }
      expect((await save(workspace, 'new.txt')).status, workspace).toBe(403);
      for (const action of ['stage', 'commit', 'discard', 'switch', 'push', 'fetch']) {
        const body = { workspace, repo: '.', paths: ['x'], message: 'x', branch: 'x', confirm: { files: ['x'] } };
        expect((await send('POST', `/api/git/${action}`, body)).status, `${action} ${workspace}`).toBe(403);
        // Named in the query, a project stands for nothing: the route reads the body.
        expect((await send('POST', `/api/git/${action}${at(project)}`, { ...body, workspace: undefined })).status, action).toBe(403);
      }
    }
    expect(existsSync(join(elsewhere, 'new.txt'))).toBe(false);
  });

  it('do not leave the project by the path of the file', async () => {
    writeFileSync(join(root, 'private.txt'), 'of the user');
    symlinkSync(root, join(project, 'out'), 'junction');
    for (const path of [join(root, 'private.txt'), 'out/private.txt', '../../private.txt', 'out/../../../private.txt', '.ordewell/sessions/session-earlier.json', '.ORDEWELL/sessions/x.json', '.git/config']) {
      expect((await send('GET', `/api/files/content${at(project, `&path=${encodeURIComponent(path)}`)}`)).status, path).toBeGreaterThanOrEqual(400);
      expect((await save(project, path)).status, path).toBeGreaterThanOrEqual(400);
    }
    expect((await save(project, 'out/new.txt')).status).toBeGreaterThanOrEqual(400);
    expect(readFileSync(join(root, 'private.txt'), 'utf8')).toBe('of the user');
    expect(existsSync(join(root, 'new.txt'))).toBe(false);
  });

  it('are reached in the repositories of a project that is a group of them, and in no repository beside it', async () => {
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd, stdio: 'pipe' });
    const beside = join(homedir(), 'projects', 'beside');
    for (const repo of [join(project, 'app'), beside]) {
      mkdirSync(repo);
      git(repo, 'init', '-q');
      writeFileSync(join(repo, 'a.txt'), 'one');
    }
    const status = (repo: string) => send('GET', `/api/git/status?workspace=${encodeURIComponent(project)}&repo=${encodeURIComponent(repo)}`);
    expect(await (await status('app')).json()).toMatchObject({ untracked: ['a.txt'] });
    expect((await send('POST', '/api/git/stage', { workspace: project, repo: 'app', paths: ['a.txt'] })).status).toBe(200);

    for (const repo of ['../beside', beside, 'app/../../beside', 'app/..']) {
      expect((await status(repo)).status, repo).toBeGreaterThanOrEqual(400);
      expect((await send('POST', '/api/git/stage', { workspace: project, repo, paths: ['a.txt'] })).status, repo).toBeGreaterThanOrEqual(400);
    }
    expect(git(beside, 'status', '--porcelain').toString()).toBe('?? a.txt\n');
    // A repository of the group is no project of its own.
    expect((await send('GET', `/api/git/status${at(join(project, 'app'))}`)).status).toBe(403);
  });
});

describe('an id that climbs out of its folder', () => {
  it('reaches no other folder\'s session, and writes nothing outside the project', async () => {
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(elsewhere);
    saveSession(createEmptyPlan(), 'Not for a phone', elsewhere, 'session-private');
    const saved = join(elsewhere, '.ordewell', 'sessions', readdirSync(join(elsewhere, '.ordewell', 'sessions'))[0]!);
    const before = [readdirSync(root, { recursive: true }), readdirSync(join(homedir(), 'projects'))];
    const up = relative(join(project, '.ordewell', 'sessions'), saved);
    for (const id of [up, up.replace(/\.json$/, ''), saved, join(elsewhere, '.ordewell', 'sessions'), 'session-private', '../../../../elsewhere'].map(encodeURIComponent)) {
      for (const [method, path] of [['GET', ''], ['POST', '/load'], ['POST', '/open'], ['DELETE', ''], ['GET', '/children/x'], ['GET', `/tasks/${id}/log/1`]] as const) {
        const answer = await send(method, `/api/sessions/${id}${path}${at(project)}`);
        expect(await answer.text(), `${method} ${id}${path}`).not.toContain('Not for a phone');
      }
      await send('POST', `/api/sessions/${id}/attachments${at(project)}`, { name: 'x.png', mime: 'image/png', data: 'iVBORw0KGgo=' });
      await send('GET', `/api/plans/${id}/tasks/${id}/diff${at(project)}`);
      await send('POST', `/api/workspaces/leftovers/${id}/discard${at(project)}`);
    }
    await send('POST', `/api/workspaces/leftovers/remove${at(project)}`, { path: elsewhere });
    expect([readdirSync(root, { recursive: true }), readdirSync(join(homedir(), 'projects'))]).toEqual(before);
  });
});

describe('a home folder with sessions of its own', () => {
  it('shows a phone its sessions, and neither its files nor its git', async () => {
    saveSession(createEmptyPlan(), 'Tidy the dotfiles', homedir(), 'session-home');
    mkdirSync(join(homedir(), '.ssh'), { recursive: true });
    writeFileSync(join(homedir(), '.ssh', 'id_test'), 'a key');
    try {
      const listed = await (await send('GET', `/api/sessions${at(homedir())}`)).json() as SessionListResponse;
      expect(listed.map(({ id }) => id)).toEqual(['session-home']);

      expect((await send('GET', `/api/files/content${at(homedir(), '&path=.ssh/id_test')}`)).status).toBe(403);
      expect((await send('GET', `/api/files/tree${at(homedir())}`)).status).toBe(403);
      expect((await send('GET', `/api/git/repos${at(homedir())}`)).status).toBe(403);
      expect((await save(homedir(), '.ssh/authorized_keys')).status).toBe(403);
      expect(existsSync(join(homedir(), '.ssh', 'authorized_keys'))).toBe(false);
      // A project in it is a project like any other.
      expect((await send('GET', `/api/files/tree${at(project)}`)).status).toBe(200);
      // And the computer's own user reads what they like.
      expect((await send('GET', `/api/files/content${at(homedir(), '&path=.ssh/id_test')}`, undefined, false)).status).toBe(200);
    } finally {
      rmSync(join(homedir(), '.ordewell', 'sessions'), { recursive: true, force: true });
      rmSync(join(homedir(), '.ssh'), { recursive: true, force: true });
    }
  });
});

describe('a session in a run\'s worktree', () => {
  it('is listed to a phone and opened by it once the computer holds it, and none is started there', async () => {
    const worktree = join(project, '.ordewell', 'worktrees', '1d50fb9c', '427-a-task');
    mkdirSync(worktree, { recursive: true });
    saveSession(createEmptyPlan(), 'Work in a worktree', worktree, 'session-inner');
    const opened = () => send('POST', `/api/sessions/session-inner/load${at(worktree)}`);
    const folders = async (phone = true) => ((await (await send('GET', '/api/workspaces', undefined, phone)).json()) as WorkspacesResponse).workspaces;
    expect((await opened()).status).toBe(403);
    expect(await folders()).toEqual([project]);

    expect((await send('POST', `/api/sessions/session-inner/load${at(worktree)}`, undefined, false)).status).toBe(200);

    expect(await folders()).toEqual([project, worktree]);
    expect((await opened()).status).toBe(200);
    expect(await (await send('GET', `/api/sessions/session-inner${at(worktree)}`)).json()).toMatchObject({ meta: { goal: 'Work in a worktree' } });
    expect((await send('POST', `/api/plans/session-new/converse/start${at(worktree)}`, { goal: 'x' })).status).toBe(403);
    const { projects } = await (await send('GET', '/api/workspaces/projects')).json() as { projects: { path: string }[] };
    expect(projects.map(({ path }) => path)).toEqual([project]);
  });
});

describe('the folders a phone is told of', () => {
  it('are the projects alone, where a client on the computer is told of every folder with Ordewell\'s state', async () => {
    const pinned = join(homedir(), 'projects', 'pinned');
    mkdirSync(join(pinned, '.ordewell'), { recursive: true });
    const folders = async (phone: boolean) => ((await (await send('GET', '/api/workspaces', undefined, phone)).json()) as WorkspacesResponse).workspaces;
    expect(await folders(true)).toEqual([project]);
    expect(await folders(false)).toEqual(expect.arrayContaining([pinned, project]));
  });
});

describe('a client on the computer', () => {
  it('works in any folder, as before', async () => {
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(elsewhere);
    expect((await save(elsewhere, 'new.txt', false)).status).toBe(200);
    expect((await send('GET', `/api/files/content${at(elsewhere, '&path=new.txt')}`, undefined, false)).status).toBe(200);
    expect((await send('GET', `/api/sessions${at(elsewhere)}`, undefined, false)).status).toBe(200);
  });
});
