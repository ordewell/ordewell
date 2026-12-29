import { mkdirSync, mkdtempSync, realpathSync, renameSync, statSync, symlinkSync, unlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it, expect } from 'vitest';
import { DAEMON_ROUTES, type RouteSpec } from '@ordewell/core';
import { removeDir } from '@ordewell/core/testing';
import { decidePhoneRequest, decidePhoneSocket, offeredToPhone } from '../phoneGate';

const rows: Array<[string, RouteSpec]> = Object.entries(DAEMON_ROUTES);
/** A request for the row, each `:param` filled with one segment. */
const pathOf = (spec: RouteSpec) => spec.path.replace(/:[A-Za-z]+/g, 'x1');

let root: string;
let project: string;
let stranger: string;
const projects = new Set<string>();
const isProject = (folder: string) => projects.has(folder);
/** One more folder the computer has sessions in. */
const listed = (folder: string) => { projects.add(folder); return folder; };

beforeAll(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ordewell-gate-')));
  project = listed(join(root, 'project'));
  stranger = join(root, 'stranger');
  for (const folder of [project, stranger]) mkdirSync(folder);
});
afterAll(() => removeDir(root));

const ask = (spec: Pick<RouteSpec, 'method' | 'path'>, workspaces: string[], body?: unknown) => decidePhoneRequest({ method: spec.method, path: pathOf(spec as RouteSpec), workspaces, body }, isProject);
const read = (workspace: string) => decidePhoneRequest({ method: 'GET', path: '/api/files/content', workspaces: [workspace] }, isProject).allow;
const write = (workspace: string) => decidePhoneRequest({ method: 'PUT', path: '/api/files/content', workspaces: [], body: { workspace } }, isProject).allow;
const sessions = (workspace: string) => decidePhoneRequest({ method: 'GET', path: '/api/sessions', workspaces: [workspace] }, isProject).allow;
const start = (workspace: string) => decidePhoneRequest({ method: 'POST', path: '/api/plans/s1/start', workspaces: [], body: { goal: 'x', workspace } }, isProject).allow;
const follow = (workspace: string) => decidePhoneSocket('/ws/session/s1', [workspace], isProject).allow;

/*
 * Every route a phone may call and the folder that binds it. A route added for
 * a phone fails this until its line is here: write it only once you know which
 * folder the route works in, and that its place in this list says so.
 */
const PHONE_ROUTES = {
  'no-folder': ['server.info', 'workspaces.list', 'workspaces.projects', 'phones.push', 'phones.setPush', 'phones.dropPush', 'settings.subplannerNote', 'settings.trailerNote'],
  'in-project': [
    'workspaces.isolationPreview', 'workspaces.leftovers', 'workspaces.leftoverMerge', 'workspaces.leftoverDiscard', 'workspaces.leftoverRemove',
    'sessions.list', 'sessions.pins', 'sessions.migratePins', 'sessions.pin', 'sessions.unpin', 'sessions.open', 'sessions.get', 'sessions.load', 'sessions.close',
    'sessions.delete', 'sessions.taskLog', 'sessions.taskLogAttempt', 'sessions.disconnect', 'sessions.uploadAttachment', 'sessions.attachment', 'sessions.removeAttachments',
    'children.list', 'children.get', 'children.taskLog', 'children.taskLogAttempt', 'children.taskDiff', 'children.message', 'children.taskMessage', 'children.checkpointApprove', 'children.checkpointReject', 'children.taskStop', 'children.tree',
    'plans.execute', 'plans.stop', 'plans.stopPlanning', 'plans.executeCommand', 'plans.resumeRun', 'plans.escalations', 'plans.answerEscalation', 'plans.taskCommands', 'plans.taskMessage',
    'plans.mergeGate', 'plans.revertPreview', 'plans.isolationDiff', 'plans.taskDiff', 'plans.mergePreflight', 'plans.isolationMerge', 'plans.isolationDiscard',
    'plans.isolationCleanup', 'plans.isolationStash', 'plans.isolationFromLastCommit', 'plans.isolationRunWithout', 'plans.checkpointApprove', 'plans.checkpointReject', 'plans.resolveConflict',
    'plans.addTask', 'plans.cardEdit', 'plans.updateTask', 'plans.deleteTask', 'plans.approveReview', 'plans.converseMessage', 'plans.converseMessageNow',
    'plans.queueMessage', 'plans.unqueueMessage', 'plans.cancelResend', 'plans.fork', 'plans.rewindTargets', 'plans.rewind', 'plans.compact', 'plans.retryCompact', 'plans.prd',
    'approvals.list', 'approvals.decide', 'models.list', 'runners.list', 'skills.list', 'runners.setEnabled', 'runners.judgePick', 'settings.get',
  ],
  'project-files': [
    'files.tree', 'files.content', 'files.find', 'files.save', 'git.repos', 'git.status', 'git.branches', 'git.diff', 'git.log', 'git.show', 'git.stage', 'git.unstage',
    'git.commit', 'git.discard', 'git.branch', 'git.switch', 'git.branchDelete', 'git.stash', 'git.stashPop', 'git.stashDrop', 'git.fetch', 'git.pull', 'git.push',
  ],
  'new-session': ['plans.generate', 'plans.start', 'plans.converseStart'],
  'by-key': ['settings.update'],
};

describe('the phone gate over every daemon route', () => {
  it('knows every route a phone may call, and the folder that binds each', () => {
    const marked = Object.fromEntries(Object.keys(PHONE_ROUTES).map((mark) => [mark, rows.filter(([, spec]) => spec.phone === mark).map(([id]) => id)]));
    expect(marked).toEqual(PHONE_ROUTES);
    expect(rows.filter(([, spec]) => !(spec.phone in PHONE_ROUTES) && spec.phone !== 'computer-only')).toEqual([]);
  });

  it.each(rows)('judges %s by its row', (_id, spec) => {
    const asked = ask(spec, [project], { workspace: project });
    expect(asked.allow).toBe(spec.phone !== 'computer-only');
    // A start is done by the daemon the phone reached and handed to no other.
    expect(asked.allow && asked.ownDaemonOnly === true).toBe(spec.phone === 'new-session');
    if (spec.phone === 'computer-only' || spec.phone === 'no-folder') return;

    // A folder that is no project, wherever the request names it and whatever stands beside it.
    for (const [workspaces, body] of [
      [[stranger], { workspace: stranger }], [[stranger], {}], [[], { workspace: stranger }],
      [[project], { workspace: stranger }], [[stranger], { workspace: project }], [[project, stranger], { workspace: project }], [[stranger, project], { workspace: project }],
      [[''], { workspace: project }], [[project], { workspace: '' }], [[project], { workspace: [stranger] }], [[project], { workspace: null }],
    ] as [string[], unknown][]) expect(ask(spec, workspaces, body).allow, JSON.stringify([workspaces, body])).toBe(false);
  });

  // The daemon takes its own folder where a route finds none in the place it reads, so naming one elsewhere is naming none.
  it.each(rows.filter(([, { phone }]) => phone === 'in-project' || phone === 'project-files'))('has %s name its folder where the route reads it', (_id, spec) => {
    const inQuery = (spec.query ?? []).includes('workspace');
    expect(ask(spec, [project], inQuery ? undefined : {}).allow).toBe(inQuery);
    expect(ask(spec, [], { workspace: project }).allow).toBe(!inQuery);
    expect(ask(spec, [], {}).allow).toBe(false);
  });

  it('lets a settings change name no folder, since it is then no folder\'s', () => {
    const change = { method: 'PATCH', path: '/api/settings' } as const;
    expect(ask(change, [], { run: { autorun: true }, sessionId: 's1' }).allow).toBe(true);
    expect(ask(change, [project], { env: { OPENAI_API_KEY: 'x' }, workspace: project }).allow).toBe(false);
  });

  it('refuses a route the table lacks, and says so', () => {
    const decision = ask({ method: 'PUT', path: '/api/phones/relay' }, [project]);
    expect(decision).toMatchObject({ allow: false, status: 403 });
    expect(!decision.allow && decision.reason).toMatch(/not a route a phone may call/);
  });
});

describe('the phone gate over the session socket', () => {
  it('allows a session of a project and a child of it, and no other path', () => {
    const open = (path: string) => decidePhoneSocket(path, [project], isProject).allow;
    expect(open('/ws/session/s1')).toBe(true);
    expect(open('/ws/session/s1/child/c1')).toBe(true);
    expect(open('/ws/session/')).toBe(false);
    expect(open('/ws/session/s1/c1')).toBe(false);
    expect(open('/ws/other')).toBe(false);
  });

  it('refuses one that names no folder, or any that is no project', () => {
    for (const workspaces of [[], [''], [stranger], [project, stranger], [stranger, project]]) {
      expect(decidePhoneSocket('/ws/session/s1', workspaces, isProject).allow, workspaces.join()).toBe(false);
    }
  });
});

describe('the folder a phone names', () => {
  it('is a project by its name exactly as listed, and says nothing of a folder that is not', () => {
    mkdirSync(join(project, 'src'), { recursive: true });
    const link = join(root, 'link');
    symlinkSync(project, link, 'junction');
    const names = [`${project}/`, `${project}/.`, join(project, 'src'), `${project}/src/..`, root, link, `${link}/.`, project.toUpperCase(), 'project', '.', '/', `${project}\0`, `file://${project}`];
    const reasons = new Set([...names, stranger, join(root, 'not-there')].map((workspace) => {
      for (const allowed of [read, write, sessions, start, follow]) expect(allowed(workspace), workspace).toBe(false);
      const decision = decidePhoneRequest({ method: 'GET', path: '/api/sessions', workspaces: [workspace] }, isProject);
      return decision.allow ? '' : decision.reason;
    }));
    expect(reasons.size).toBe(1);
    // A folder the daemon does not find by itself is a project again once a session in it is open there.
    expect([...reasons][0]).toContain('open it on the computer, then try again');
  });

  // The computer's own user may work anywhere, so a listed name may itself go up from a link: the system follows the link first, and its text does not say where it leads.
  it('is refused where it goes up from a folder or is not absolute, listed or not', () => {
    for (const workspace of [`${project}/../project`, 'project', '.']) {
      listed(workspace);
      for (const allowed of [read, write, sessions, start, follow]) expect(allowed(workspace), workspace).toBe(false);
    }
  });

  it('may be a run\'s worktree with sessions of its own, to follow and not to start in', () => {
    const run = join(project, '.ordewell', 'worktrees', '1d50fb9c');
    const worktree = join(run, '427-a-task');
    const repo = join(worktree, 'site');
    const nested = join(repo, '.ordewell', 'worktrees', 'aa', '1-a-child');
    mkdirSync(nested, { recursive: true });
    for (const workspace of [worktree, repo, nested]) {
      expect(sessions(workspace), workspace).toBe(false);
      listed(workspace);
      expect(sessions(workspace), workspace).toBe(true);
      expect(follow(workspace), workspace).toBe(true);
      expect(read(workspace), workspace).toBe(true);
      expect(start(workspace), workspace).toBe(false);
    }
    expect(offeredToPhone([{ path: project }, { path: worktree }], 'in-project')).toHaveLength(2);
    expect(offeredToPhone([{ path: project }, { path: worktree }], 'new-session')).toEqual([{ path: project }]);

    // What holds the worktrees, and anything else in a state folder, stays closed even where someone kept sessions in it.
    for (const workspace of [join(project, '.ordewell'), join(project, '.ordewell', 'sessions'), join(project, '.ordewell', 'worktrees'), run,
      join(project, '.ordewell', 'sessions', 'a', 'b'), join(project, '.ORDEWELL'), join(project, '.git'), join(worktree, '.git'), join(worktree, '.ordewell')]) {
      listed(workspace);
      for (const allowed of [read, write, sessions, start, follow]) expect(allowed(workspace), workspace).toBe(false);
    }
  });

  it('is judged by where it really is, when the listed name leads through a link', () => {
    const state = join(root, 'other', '.ordewell', 'sessions');
    mkdirSync(state, { recursive: true });
    const link = listed(join(root, 'looks-like-a-project'));
    symlinkSync(state, link, 'junction');
    for (const allowed of [read, write, sessions, start, follow]) expect(allowed(link)).toBe(false);
  });
});

// It holds the computer's keys, the list of phones and the relay's address.
describe("the phone gate over Ordewell's own folder", () => {
  const own = join(homedir(), '.ordewell');
  const within = join(own, 'e2e');

  it('refuses it as a workspace, even one with sessions, however it is named', () => {
    mkdirSync(join(own, 'worktrees', 'run', 'task'), { recursive: true });
    mkdirSync(within, { recursive: true });
    const link = join(homedir(), 'looks-like-a-project');
    symlinkSync(own, link, 'junction');
    for (const workspace of [own, within, join(own, 'not-made-yet'), join(own, 'worktrees', 'run', 'task'), link, join(link, 'e2e')]) {
      listed(workspace);
      for (const allowed of [read, write, sessions, start, follow]) expect(allowed(workspace), workspace).toBe(false);
    }
  });

  // Dot folders kept in a repository of dotfiles, with links to them from the home folder.
  it('keeps the files of a project that really holds it closed', () => {
    const dotfiles = listed(join(homedir(), 'dotfiles'));
    mkdirSync(dotfiles, { recursive: true });
    expect(read(dotfiles)).toBe(true);
    renameSync(own, join(dotfiles, 'ordewell'));
    symlinkSync(join(dotfiles, 'ordewell'), own, 'junction');
    try {
      expect(read(dotfiles)).toBe(false);
      expect(write(dotfiles)).toBe(false);
      expect(sessions(dotfiles)).toBe(true);
      expect(sessions(listed(join(dotfiles, 'ordewell')))).toBe(false);
    } finally {
      unlinkSync(own);
      renameSync(join(dotfiles, 'ordewell'), own);
    }
  });

  // macOS opens a folder by its volume and file number too, and gives no real path for that name.
  it.skipIf(process.platform !== 'darwin')('refuses a folder that is there and whose real path cannot be read', () => {
    mkdirSync(within, { recursive: true });
    const numbered = (path: string) => { const { dev, ino } = statSync(path, { bigint: true }); return `/.vol/${dev}/${ino}`; };
    for (const workspace of [numbered(own), numbered(within), join(numbered(homedir()), '.ordewell'), join(numbered(own), 'not-made-yet')]) {
      listed(workspace);
      for (const allowed of [read, sessions, follow]) expect(allowed(workspace), workspace).toBe(false);
    }
  });
});

describe('a project where programs keep their keys', () => {
  it('is open for its sessions, and closed for its files and git', () => {
    const home = homedir();
    for (const name of ['.ssh', '.config', '.claude', 'Library', 'AppData', 'notes', 'dotted.name']) mkdirSync(join(home, name, 'inside'), { recursive: true });
    const link = join(root, 'home-by-another-name');
    symlinkSync(home, link, 'junction');
    for (const workspace of [home, join(home, '..'), link, join(home, '.ssh'), join(home, '.config', 'inside'), join(home, '.claude'), join(home, 'Library', 'inside'), join(home, 'AppData')]) {
      listed(workspace);
      expect(sessions(workspace), workspace).toBe(true);
      expect(follow(workspace), workspace).toBe(true);
      expect(read(workspace), workspace).toBe(false);
      expect(write(workspace), workspace).toBe(false);
    }
    for (const workspace of [join(home, 'notes'), join(home, 'notes', 'inside'), join(home, 'dotted.name')]) {
      listed(workspace);
      expect(read(workspace), workspace).toBe(true);
      expect(write(workspace), workspace).toBe(true);
    }

    // The home folder itself a repository: git in any folder of it works on the home's files, until that folder has a repository of its own.
    mkdirSync(join(home, '.git'));
    expect(read(join(home, 'notes'))).toBe(false);
    mkdirSync(join(home, 'notes', '.git'));
    expect(read(join(home, 'notes'))).toBe(true);
  });
});
