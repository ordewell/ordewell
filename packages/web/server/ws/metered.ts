/**
 * Asks a daemon to tell a socket's stream in fewer frames: what the relay link
 * sends for a phone, whose every frame its relay counts (ADR-0090). A header
 * and not the phone's mark, since the daemon that holds the session may be
 * another than the link's, and one that does not know it leaves the stream as
 * it is. No credential: it only makes a stream's text come in larger pieces.
 */
export const METERED_HEADER = 'x-ordewell-metered';
