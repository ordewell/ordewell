/**
 * Asks a daemon to tell a socket's stream in fewer frames, and to send of a
 * very large session the recent part (`lightCopy.ts`): what the relay link
 * sends for a phone, whose every frame its relay counts (ADR-0090). A header
 * and not the phone's mark, since the daemon that holds the session may be
 * another than the link's, and one that does not know it answers as it does
 * any client. No credential: it only makes what is said shorter.
 */
export const METERED_HEADER = 'x-ordewell-metered';
