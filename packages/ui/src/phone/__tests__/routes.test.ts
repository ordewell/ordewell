import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DAEMON_CONTRACT, DAEMON_ROUTES, OLDEST_PHONE_CONTRACT, type DaemonRouteId } from '@ordewell/core';
import { OLDEST_DAEMON_CONTRACT, PHONE_CONTRACT, phoneRouteTable } from '../routes';

const APP_FILE = resolve(__dirname, '../../../../../ios/OrdewellKit/Sources/OrdewellKit/Resources/session-routes.json');

describe('what the iOS app asks of a computer', () => {
  // `vitest run -u` in packages/ui writes it after a change here.
  it('is what the app holds the web view to', async () => {
    await expect(`${JSON.stringify(phoneRouteTable(), null, 2)}\n`).toMatchFileSnapshot(APP_FILE);
  });

  it('is only what a phone may call', () => {
    for (const id of Object.keys(phoneRouteTable().routes)) expect(DAEMON_ROUTES[id as DaemonRouteId].phone, id).not.toBe('computer-only');
  });

  it('names the session of every route that is one session\'s', () => {
    for (const [id, route] of Object.entries(phoneRouteTable().routes)) {
      const named = /^(sessions|children|plans|approvals)\./.test(id) && id !== 'sessions.list';
      expect(route.session !== undefined, id).toBe(named);
    }
  });

  it('is built for a contract this daemon still answers', () => {
    expect(PHONE_CONTRACT).toBeGreaterThanOrEqual(OLDEST_PHONE_CONTRACT);
    expect(OLDEST_DAEMON_CONTRACT).toBeLessThanOrEqual(DAEMON_CONTRACT);
    expect(OLDEST_DAEMON_CONTRACT).toBeLessThanOrEqual(PHONE_CONTRACT);
  });
});
