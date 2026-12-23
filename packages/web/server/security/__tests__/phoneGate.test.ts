import { mkdirSync, statSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { DAEMON_ROUTES, type RouteSpec } from '@ordewell/core';
import { decidePhoneRequest, decidePhoneRoute, decidePhoneSocket } from '../phoneGate';

const rows: Array<[string, RouteSpec]> = Object.entries(DAEMON_ROUTES);
/** A request for the row, each `:param` filled with one segment. */
const requestOf = (spec: RouteSpec) => spec.path.replace(/:[A-Za-z]+/g, 'x1');

describe('the phone gate over every daemon route', () => {
  it.each(rows)('judges %s by its row', (_id, spec) => {
    // A settings update with no keys at all stands for the by-key row: it is judged by what it carries, tested in app.phoneOrigin.test.ts.
    const decision = decidePhoneRoute(spec.method, requestOf(spec), {});
    expect(decision.allow).toBe(spec.phone !== 'computer-only');
    // A start is allowed only as far as the daemon's own server, which judges its folder.
    expect(decision.allow && decision.ownDaemonOnly === true).toBe(spec.phone === 'in-project');
  });

  it('starts sessions by the three routes that open a planner conversation, and marks no other so', () => {
    expect(rows.filter(([, spec]) => spec.phone === 'in-project').map(([id]) => id)).toEqual(['plans.generate', 'plans.start', 'plans.converseStart']);
  });

  it('refuses a route the table lacks, and says so', () => {
    const decision = decidePhoneRoute('PUT', '/api/phones/relay');
    expect(decision).toMatchObject({ allow: false, status: 403 });
    expect(!decision.allow && decision.reason).toMatch(/not a route a phone may call/);
  });
});

describe('the phone gate over the session socket', () => {
  it('allows a session and a child of it, and no other path', () => {
    expect(decidePhoneSocket('/ws/session/s1').allow).toBe(true);
    expect(decidePhoneSocket('/ws/session/s1/child/c1').allow).toBe(true);
    expect(decidePhoneSocket('/ws/session/').allow).toBe(false);
    expect(decidePhoneSocket('/ws/session/s1/c1').allow).toBe(false);
    expect(decidePhoneSocket('/ws/other').allow).toBe(false);
  });
});

// Any folder is a workspace (ADR-0071), and Ordewell's own holds the computer's keys, the list of phones and the relay's address.
describe("the phone gate over Ordewell's own folder", () => {
  const own = join(homedir(), '.ordewell');
  const inside = join(own, 'e2e');

  it('refuses it as a workspace, read or written, however it is spelled', () => {
    mkdirSync(inside, { recursive: true });
    const link = join(homedir(), 'looks-like-a-project');
    symlinkSync(own, link, 'junction');
    for (const workspace of [own, inside, join(own, 'not-made-yet'), `${homedir()}/x/../.ordewell`, link, join(link, 'e2e')]) {
      expect(decidePhoneRequest({ method: 'GET', path: '/api/files/content', workspaces: [workspace] }).allow, workspace).toBe(false);
      expect(decidePhoneRequest({ method: 'PUT', path: '/api/files/content', workspaces: [], body: { workspace, path: 'devices.json' } }).allow, workspace).toBe(false);
      expect(decidePhoneSocket('/ws/session/s1', [workspace]).allow, workspace).toBe(false);
    }
  });

  // The daemon hands the name on as it is, and the system follows a link before it goes up from it; the text of the name does not.
  it('refuses a name that goes up from a folder, or is not absolute', () => {
    mkdirSync(inside, { recursive: true });
    const link = join(homedir(), 'links-inside');
    symlinkSync(inside, link, 'junction');
    for (const workspace of [`${link}/..`, `${link}/../`, `${link}/../e2e`, `${link}/./..`, 'e2e', '.']) {
      expect(decidePhoneRequest({ method: 'GET', path: '/api/files/content', workspaces: [workspace] }).allow, workspace).toBe(false);
      expect(decidePhoneRequest({ method: 'POST', path: '/api/plans/s1/start', workspaces: [], body: { goal: 'x', workspace } }).allow, workspace).toBe(false);
      expect(decidePhoneSocket('/ws/session/s1', [workspace]).allow, workspace).toBe(false);
    }
  });

  // macOS opens a folder by its volume and file number too, and gives no real path for that name.
  it.skipIf(process.platform !== 'darwin')('refuses a folder that is there and whose real path cannot be read', () => {
    mkdirSync(inside, { recursive: true });
    const numbered = (path: string) => { const { dev, ino } = statSync(path, { bigint: true }); return `/.vol/${dev}/${ino}`; };
    for (const workspace of [numbered(own), numbered(inside), join(numbered(homedir()), '.ordewell'), join(numbered(own), 'not-made-yet')]) {
      expect(decidePhoneRequest({ method: 'GET', path: '/api/files/content', workspaces: [workspace] }).allow, workspace).toBe(false);
      expect(decidePhoneSocket('/ws/session/s1', [workspace]).allow, workspace).toBe(false);
    }
  });

  it('allows any other folder, and one that only begins with its name', () => {
    expect(decidePhoneRequest({ method: 'GET', path: '/api/files/content', workspaces: [homedir()] }).allow).toBe(true);
    expect(decidePhoneRequest({ method: 'GET', path: '/api/files/content', workspaces: [`${own}-notes`] }).allow).toBe(true);
    expect(decidePhoneRequest({ method: 'GET', path: '/api/files/content', workspaces: [`${homedir()}/..notes/`] }).allow).toBe(true);
    expect(decidePhoneRequest({ method: 'PUT', path: '/api/files/content', workspaces: [], body: { workspace: homedir() } }).allow).toBe(true);
  });

  it('still judges the route first', () => {
    expect(decidePhoneRequest({ method: 'POST', path: '/api/server/shutdown', workspaces: [] }).allow).toBe(false);
    expect(decidePhoneRequest({ method: 'PATCH', path: '/api/settings', workspaces: [], body: { env: { OPENAI_API_KEY: 'x' } } }).allow).toBe(false);
  });
});
