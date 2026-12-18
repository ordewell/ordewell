/**
 * Whether a request came from a paired phone (ADR-0084).
 *
 * The flag is a membership in a set of request objects held in this process:
 * the relay link, which carries a phone's request in, marks the `Request` it
 * hands the app, or the `IncomingMessage` it hands the upgrade, and nothing
 * else can. It is not a header, a query or a body, so no local client can send
 * it, and `createRequestListener` builds each `Request` it serves fresh, so
 * nothing a local caller's request carries reaches the set.
 */
const phoneRequests = new WeakSet<object>();

/** Marks a request as a phone's. Only the relay link calls this. */
export function markPhoneOrigin<T extends object>(request: T): T {
  phoneRequests.add(request);
  return request;
}

export function isPhoneOrigin(request: object): boolean {
  return phoneRequests.has(request);
}
