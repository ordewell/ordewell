import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { bearerHeaderValue, getSessionsDir, saveSession, type LegacyPlanState } from '@ordewell/core';
import { removeDir } from '@ordewell/core/testing';
import { createApp } from '../app';
import { OrchestratorPool } from '../pool/orchestratorPool';
import { markPhoneOrigin } from '../security/phoneOrigin';
import { withReadyPlanner } from './readyPlanner';

/*
 * What a phone may start, over the daemon's own app and pool (ADR-0084): a
 * session in a folder this computer has sessions in, and each one once.
 */

withReadyPlanner();

const TOKEN = 'the-daemons-token';
const PORT = 4711;
const plan = { status: 'draft', runners: ['claude-code'], generatedAt: '2026-07-21T10:00:00.000Z', lastUpdated: '2026-07-21T10:00:00.000Z', tasks: [], conversationHistory: [] } as unknown as LegacyPlanState;

let root: string;
let project: string;
let pool: OrchestratorPool;
let starts: { id: string; goal: string; workspace: string }[];
/** What the stubbed first turn does once it has saved the session. */
let turn: () => Promise<void>;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ordewell-phone-start-')));
  // Where the daemon looks for projects: a folder of the home's.
  project = join(homedir(), 'projects', 'site');
  mkdirSync(project, { recursive: true });
  saveSession(plan, 'An earlier goal', project, 'session-earlier');
  pool = new OrchestratorPool({ accountLimitCollectors: () => [] });
  starts = [];
  turn = async () => undefined;
  const started = async (id: string, goal: string, workspace: string): Promise<LegacyPlanState> => {
    starts.push({ id, goal, workspace });
    // As the session is saved: once the goal is admitted, which is not in the tick it came in.
    await new Promise((resolve) => setTimeout(resolve, 20));
    saveSession(plan, goal, workspace, id);
    await turn();
    return plan;
  };
  vi.spyOn(pool, 'startPlanning').mockImplementation((id, goal, _runners, workspace) => started(id, goal, workspace));
  vi.spyOn(pool, 'startUnattendedPlanning').mockImplementation(async (id, goal, _runners, workspace) => { await started(id, goal, workspace); });
});
afterEach(async () => {
  pool.destroyAll();
  vi.restoreAllMocks();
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
const startIn = (workspace: string, id = 'session-new', phone = true) => send('POST', `/api/plans/${id}/converse/start?workspace=${encodeURIComponent(workspace)}`, { goal: 'Ship it' }, phone);
const code = async (response: Response) => ((await response.json()) as { code?: string; error?: string });

describe('the projects a phone is offered', () => {
  it('are the folders with sessions, the last used first', async () => {
    const other = join(homedir(), 'projects', 'app');
    mkdirSync(join(homedir(), 'projects', 'no-sessions', '.ordewell'), { recursive: true });
    mkdirSync(other, { recursive: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    saveSession(plan, 'Later', other, 'session-later');

    const { projects } = await (await send('GET', '/api/workspaces/projects')).json() as { projects: { path: string; lastUsedAt: string }[] };
    expect(projects.map(({ path }) => path)).toEqual([other, project]);
    expect(Date.parse(projects[0]!.lastUsedAt)).toBeGreaterThan(0);
  });
});

describe('a session started from a phone', () => {
  it('starts in a folder with sessions, with the goal, planner and runners it names', async () => {
    const answer = await send('POST', `/api/plans/session-new/converse/start?workspace=${encodeURIComponent(project)}`, {
      goal: 'Ship it', surface: 'phone', planner: { provider: 'openrouter', model: 'openrouter/auto' }, enabledRunners: ['claude-code'],
    });
    expect(answer.status).toBe(200);
    expect(starts).toEqual([{ id: 'session-new', goal: 'Ship it', workspace: project }]);
    expect(vi.mocked(pool.startPlanning).mock.calls[0]?.[5]).toMatchObject({ planner: { provider: 'openrouter', model: 'openrouter/auto' }, enabledRunners: ['claude-code'] });
  });

  it.each(['converse/start', 'generate', 'start'])('is refused by %s in a folder that is no project, however it is named', async (route) => {
    const plain = join(root, 'plain');
    const inside = join(project, 'src');
    // State a phone itself can make, which is no session.
    mkdirSync(join(root, 'pinned', '.ordewell', 'sessions'), { recursive: true });
    mkdirSync(plain);
    mkdirSync(inside, { recursive: true });
    const link = join(root, 'link');
    symlinkSync(project, link, 'junction');
    const own = join(homedir(), '.ordewell');
    mkdirSync(own, { recursive: true });
    const names = [
      plain, inside, join(root, 'pinned'), join(root, 'gone'), homedir(), '/', link, join(link, '.'), `${project}/`, `${project}/.`, `${link}/..`, `${plain}/../plain`,
      'site', '.', own, join(own, 'e2e'), `${project}\0`, `file://${project}`, '~/projects/site',
      ...(process.platform === 'darwin' ? [`/.vol/${statSync(project, { bigint: true }).dev}/${statSync(project, { bigint: true }).ino}`, `/private${project}`, project.toUpperCase()] : []),
    ];
    for (const workspace of names) {
      const query = await send('POST', `/api/plans/session-new/${route}?workspace=${encodeURIComponent(workspace)}`, { goal: 'x' });
      expect(query.status, `query ${workspace}`).toBe(403);
      const body = await send('POST', `/api/plans/session-new/${route}`, { goal: 'x', workspace });
      expect(body.status, `body ${workspace}`).toBe(403);
      // Beside a project, whichever of the two the route would take.
      const both = await send('POST', `/api/plans/session-new/${route}?workspace=${encodeURIComponent(project)}`, { goal: 'x', workspace });
      expect(both.status, `both ${workspace}`).toBe(403);
      const twice = await send('POST', `/api/plans/session-new/${route}?workspace=${encodeURIComponent(project)}&workspace=${encodeURIComponent(workspace)}`, { goal: 'x' });
      expect(twice.status, `twice ${workspace}`).toBe(403);
    }
    expect(starts).toEqual([]);
  });

  it('is refused with no folder named, an empty one, or one that is no text: the daemon would take its own', async () => {
    const at = `?workspace=${encodeURIComponent(project)}`;
    const asked: [string, unknown][] = [
      ['', { goal: 'x' }], ['?workspace=', { goal: 'x' }], [`?workspace=&workspace=${encodeURIComponent(project)}`, { goal: 'x' }],
      [at, { goal: 'x', workspace: '' }], [at, { goal: 'x', workspace: [project] }], [at, { goal: 'x', workspace: { path: project } }], [at, { goal: 'x', workspace: null }],
    ];
    for (const [query, body] of asked) expect((await send('POST', `/api/plans/session-new/converse/start${query}`, body)).status, `${query} ${JSON.stringify(body)}`).toBe(403);
    expect(starts).toEqual([]);
  });

  it('cannot make a folder a project first', async () => {
    const target = join(homedir(), 'projects', 'target');
    mkdirSync(target);
    const at = `workspace=${encodeURIComponent(target)}`;
    await send('PUT', `/api/sessions/session-x/pin?${at}`);
    await send('POST', `/api/sessions/session-x/attachments?${at}`, { name: 'x.png', mime: 'image/png', data: 'iVBORw0KGgo=' });
    await send('POST', `/api/sessions/session-x/open?${at}`);
    await send('POST', `/api/sessions/session-x/load?${at}`);
    await send('PATCH', '/api/settings', { workspace: target, sessionId: 'session-x', run: { autorun: false } });
    await send('PUT', '/api/files/content', { workspace: target, repo: '.', path: '.ordewell/sessions/x.json', text: '{}', baseHash: null });
    await send('POST', `/api/plans/session-x/converse/message?${at}`, { message: 'hi' });
    expect((await startIn(target)).status).toBe(403);
    expect(starts).toEqual([]);
  });

  // The file routes refuse a path with `.ordewell` in it, and saw none when the folder itself was the workspace.
  it.each(['.ordewell', '.ORDEWELL', '.ordewell/sessions', '.git'])('cannot write a session into a folder by naming its %s as the workspace', async (inside) => {
    const target = join(root, 'target');
    const sessions = getSessionsDir(target);
    mkdirSync(sessions, { recursive: true });
    mkdirSync(join(target, '.git'));
    const from = getSessionsDir(project);
    const text = readFileSync(join(from, readdirSync(from).find((name) => name.endsWith('.json'))!), 'utf8');
    const path = inside.endsWith('sessions') ? 'evil.json' : 'sessions/evil.json';
    for (const workspace of [join(target, inside), join(target, inside, 'gone')]) {
      expect((await send('PUT', '/api/files/content', { workspace, repo: '.', path, text, baseHash: null })).status).toBe(403);
      expect((await send('GET', `/api/files/tree?repo=.&workspace=${encodeURIComponent(workspace)}`)).status).toBe(403);
    }
    expect(existsSync(join(sessions, 'evil.json'))).toBe(false);
    await send('POST', `/api/sessions/session-earlier/load?workspace=${encodeURIComponent(target)}`);
    expect((await startIn(target)).status).toBe(403);
    expect(starts).toEqual([]);
  });

  it('is started once, sent twice at the same moment', async () => {
    const [first, second] = await Promise.all([startIn(project), startIn(project)]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    expect(await code(first.status === 409 ? first : second)).toMatchObject({ code: 'session_exists' });
    expect(starts).toHaveLength(1);
  });

  it('is started once, sent again by any of its routes while its first turn runs, and after it', async () => {
    let finish = (): void => undefined;
    // Made here, not as the turn begins: the requests below can all be answered before it has.
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    turn = () => finished;
    const first = startIn(project);
    await vi.waitFor(() => expect(starts).toHaveLength(1));
    for (const route of ['converse/start', 'generate', 'start']) {
      expect((await send('POST', `/api/plans/session-new/${route}?workspace=${encodeURIComponent(project)}`, { goal: 'Ship it' })).status, route).toBe(409);
    }
    finish();
    expect((await first).status).toBe(200);
    expect((await startIn(project)).status).toBe(409);
    expect((await startIn(project, 'session-earlier')).status).toBe(409);
    expect(starts).toHaveLength(1);
  });

  it('may be sent again when its start left no session behind', async () => {
    vi.mocked(pool.startPlanning).mockRejectedValueOnce(new Error('no planner'));
    expect((await startIn(project)).status).toBe(500);
    expect((await startIn(project)).status).toBe(200);
    expect(starts).toHaveLength(1);
  });

  it('is no rule for a client on the computer', async () => {
    const elsewhere = join(root, 'new-folder');
    mkdirSync(elsewhere);
    expect((await startIn(elsewhere, 'session-local', false)).status).toBe(200);
    expect((await startIn(elsewhere, 'session-local', false)).status).toBe(200);
    expect(starts).toHaveLength(2);
    expect(getSessionsDir(elsewhere).startsWith(elsewhere)).toBe(true);
  });
});

describe('what stays on the computer', () => {
  it.each([
    ['a provider key', 'PATCH', '/api/settings', { env: { ANTHROPIC_API_KEY: 'x' } }],
    ['the relay', 'PATCH', '/api/settings', { env: { ORDEWELL_RELAY_URL: 'wss://mine.example' } }],
    ['the connectors of the account', 'PATCH', '/api/settings', { run: { tasksUseClaudeAiConnectors: true } }],
    ['a key hidden beside an allowed setting', 'PATCH', '/api/settings', { autonomousMode: true, env: { OPENAI_API_KEY: 'x' } }],
    ['the containers, read', 'GET', '/api/settings/containers', undefined],
    ['the containers, changed', 'PATCH', '/api/settings/containers', { on: true }],
    ['the accounts, listed', 'GET', '/api/accounts', undefined],
    ['an account, renamed', 'PATCH', '/api/accounts/claude-code:work', { label: 'x' }],
    ['the phones', 'GET', '/api/phones', undefined],
    ['a skill, written', 'POST', '/api/skills', { name: 'x' }],
    ['a skill, removed', 'DELETE', '/api/skills/x', undefined],
    ['an update', 'POST', '/api/server/update', undefined],
  ])('refuses a phone %s', async (_what, method, path, body) => {
    expect((await send(method, path, body)).status).toBe(403);
  });
});
