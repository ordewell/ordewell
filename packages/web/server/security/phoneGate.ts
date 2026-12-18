/**
 * What a phone-origin request may reach (ADR-0084). A phone has the full
 * control of a session minus a short computer-only list, and the list is the
 * rows of `DAEMON_ROUTES` marked so: a request no row names is refused like
 * one of them, so a route added later starts closed. The HTTP middleware and
 * the socket upgrade both ask here, as both ask `decideAdmission`; a request
 * not marked as a phone's (`isPhoneOrigin`) never reaches either.
 */

import { phoneAccessFor, phoneSettingsRefusal } from '@ordewell/core';

export type PhoneDecision = { allow: true } | { allow: false; status: 403; reason: string };

const ALLOW: PhoneDecision = { allow: true };

const refuse = (reason: string): PhoneDecision => ({ allow: false, status: 403, reason });

/**
 * The route's own decision for a phone. `body` is read only for a row marked
 * `by-key` (the settings update), and undefined when it could not be read.
 */
export function decidePhoneRoute(method: string, path: string, body?: unknown): PhoneDecision {
  const access = phoneAccessFor(method, path);
  if (access === 'allowed') return ALLOW;
  if (access === 'by-key') {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return refuse(`Refused: ${method} ${path} from a phone must carry a JSON object, which is checked key by key.`);
    }
    const reason = phoneSettingsRefusal(body as Record<string, unknown>);
    return reason ? refuse(reason) : ALLOW;
  }
  if (access === 'computer-only') return refuse(`Refused: ${method} ${path} can be done only from the computer, not from a phone.`);
  return refuse(`Refused: ${method} ${path} is not a route a phone may call.`);
}

/** The streams a phone follows a session by: its own, or a child plan's of it. The socket carries nothing from the client. */
const PHONE_SOCKET_PATH = /^\/ws\/session\/[^/]+(?:\/child\/[^/]+)?$/;

export function decidePhoneSocket(pathname: string): PhoneDecision {
  return PHONE_SOCKET_PATH.test(pathname) ? ALLOW : refuse(`Refused: ${pathname} is not a stream a phone may open.`);
}
