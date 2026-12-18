import { describe, it, expect } from 'vitest';
import { DAEMON_ROUTES, type RouteSpec } from '@ordewell/core';
import { decidePhoneRoute, decidePhoneSocket } from '../phoneGate';

const rows: Array<[string, RouteSpec]> = Object.entries(DAEMON_ROUTES);
/** A request for the row, each `:param` filled with one segment. */
const requestOf = (spec: RouteSpec) => spec.path.replace(/:[A-Za-z]+/g, 'x1');

describe('the phone gate over every daemon route', () => {
  it.each(rows)('judges %s by its row', (_id, spec) => {
    // A settings update with no keys at all stands for the by-key row: it is judged by what it carries, tested in app.phoneOrigin.test.ts.
    const decision = decidePhoneRoute(spec.method, requestOf(spec), {});
    expect(decision.allow).toBe(spec.phone !== 'computer-only');
  });

  it('refuses a route the table lacks, and says so', () => {
    const decision = decidePhoneRoute('POST', '/api/phones/pair');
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
