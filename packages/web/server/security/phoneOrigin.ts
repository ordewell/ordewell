import type { Duplex } from 'node:stream';

/**
 * Whether a request came from a paired phone (ADR-0084).
 *
 * The flag is a membership in a set of objects held in this process. The relay
 * link carries a phone's requests to the daemon's own server over connections
 * it makes in memory (`phoneConnection`) and marks each, so every request and
 * upgrade the server parses from one is a phone's; the node adapter hands the
 * mark on to the `Request` it builds. It is not a header, a query or a body,
 * and no connection to the daemon's port is marked, so no local client can set it.
 */
const phoneRequests = new WeakSet<object>();
const phoneConnections = new WeakSet<object>();

/** Marks a request as a phone's. */
export function markPhoneOrigin<T extends object>(request: T): T {
  phoneRequests.add(request);
  return request;
}

/** Marks a connection as a phone's, and so every request on it. Only the relay link's own are. */
export function markPhoneConnection(connection: Duplex): void {
  phoneConnections.add(connection);
}

export function isPhoneOrigin(request: object): boolean {
  if (phoneRequests.has(request)) return true;
  const { socket } = request as { socket?: unknown };
  return typeof socket === 'object' && socket !== null && phoneConnections.has(socket);
}
