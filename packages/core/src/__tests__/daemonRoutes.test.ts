import { describe, it, expect } from 'vitest';
import { DAEMON_ROUTES, type RouteSpec } from '../daemonRoutes';

// Whether each row names a route the daemon serves is packages/web's check;
// these are what a row must hold for a client to build a call from it.
const rows: Array<[string, RouteSpec]> = Object.entries(DAEMON_ROUTES);

describe('the daemon route table', () => {
  it('keeps every path under /api, with its query left to the row', () => {
    expect(rows.filter(([, spec]) => !/^\/api(\/[A-Za-z0-9:._-]+)*$/.test(spec.path)).map(([id]) => id)).toEqual([]);
  });

  // A client sends a live row to the host holding the session it names.
  it('names a live row its session by one of its own path params', () => {
    expect(rows.filter(([, spec]) => spec.live !== undefined && !spec.path.split('/').includes(`:${spec.live}`)).map(([id]) => id)).toEqual([]);
  });

  // The daemon keeps one session per id: without the caller's workspace it could not tell another project's from its own.
  it('lets a live row name the workspace it is asked from', () => {
    expect(rows.filter(([, spec]) => spec.live !== undefined && !(spec.query ?? []).includes('workspace')).map(([id]) => id)).toEqual([]);
  });

  // A phone reaches the daemon through the relay (ADR-0084): a row nobody
  // marked is a route nobody decided on, and the daemon refuses it to a phone.
  it('marks every row for a phone', () => {
    const marks = ['allowed', 'computer-only', 'by-key', 'in-project'];
    expect(rows.filter(([, spec]) => !marks.includes((spec as { phone?: string }).phone ?? '')).map(([id]) => id)).toEqual([]);
  });

  // The whole of what a phone may not do, written out so a new row there is a decision someone reads.
  it('keeps these rows, and only these, computer-only', () => {
    const computerOnly = rows.filter(([, spec]) => (spec as { phone?: string }).phone === 'computer-only').map(([id]) => id);
    expect(computerOnly).toEqual([
      'server.shutdown',
      'accounts.list',
      'accounts.add',
      'accounts.rename',
      'accounts.remove',
      'accounts.login',
      'phones.list',
      'phones.pair',
      'phones.endInvite',
      'phones.remove',
      'settings.containers',
      'settings.updateContainers',
    ]);
  });

  // What starts a session, and only that: a start added later must be judged by its folder too.
  it('keeps these rows, and only these, to the folders the computer has sessions in', () => {
    const inProject = rows.filter(([, spec]) => spec.phone === 'in-project').map(([id]) => id);
    expect(inProject).toEqual(['plans.generate', 'plans.start', 'plans.converseStart']);
  });

  // A route that mixes credentials with run settings is split by the keys of its body, never allowed or refused whole.
  it('splits only the settings update by key', () => {
    const byKey = rows.filter(([, spec]) => (spec as { phone?: string }).phone === 'by-key').map(([id]) => id);
    expect(byKey).toEqual(['settings.update']);
  });

  it('never lets a query key shadow a path param', () => {
    const shadowed = rows.filter(([, spec]) => (spec.query ?? []).some((key) => spec.path.split('/').includes(`:${key}`)));
    expect(shadowed.map(([id]) => id)).toEqual([]);
  });
});
