import type { DaemonTransport } from '@ordewell/ui/host';
import { isRouteId } from '../../shared/routes';

/**
 * The session host's daemon, through main (ADR-0063 H4): every call is a
 * route id main checks against its allowlist and turns into a request with
 * the bearer, and the socket is main's. The bridge is read on each call, not
 * kept: the preload's object is the window's, and a test puts its own there.
 */
export const electronTransport: DaemonTransport = {
  call: async (route, params, body) => {
    // main refuses a route outside its table too; asking here keeps the id typed without a cast.
    if (!isRouteId(route)) return { ok: false, error: `The desktop app does not reach the daemon route ${route}.` };
    return window.ordewell.daemon.call(route, params, body);
  },
  subscribe: (sessionId, listener) => window.ordewell.daemon.subscribe(sessionId, listener),
  subscribeChild: (rootId, childId, listener) => window.ordewell.daemon.subscribeChild(rootId, childId, listener),
  status: () => window.ordewell.daemon.status(),
  onStatus: (listener) => window.ordewell.daemon.onStatus(listener),
  join: (sessionId) => window.ordewell.daemon.join(sessionId),
  leave: (sessionId) => window.ordewell.daemon.leave(sessionId),
};
