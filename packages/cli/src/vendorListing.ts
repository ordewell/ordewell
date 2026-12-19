/*
 * How the terminal words an API provider's model list that did not load,
 * where the daemon offers the last good list meanwhile (`providerStale`,
 * ADR-0040): that the list shown is the one held, since when, and how to ask
 * again, as the shared webview's warning says it (#310 F5).
 */

/** When a list was loaded, as a person reads it: the time today, else the day and time. */
export function loadedWhen(at: number, now = Date.now()): string {
  const date = new Date(at);
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return new Date(now).toDateString() === date.toDateString() ? time : `${date.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${time}`;
}

const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

/**
 * One provider's warning line, as a command prints it under the list:
 * `⚠ <name>: <cause>`, or where the list shown is the last one held,
 * `⚠ <name>: showing its model list from <when>: reloading it failed: <cause>. <retry>`.
 */
export function providerListingLine(name: string, message: string, staleSince: number | undefined, retry: string, now = Date.now()): string {
  return staleSince === undefined
    ? `⚠ ${name}: ${message}`
    : `⚠ ${name}: showing its model list from ${loadedWhen(staleSince, now)}: reloading it failed: ${sentence(message)} ${retry}`;
}

/** What a one-shot command says to ask again: each run re-asks a vendor whose list failed. */
export const RERUN_TO_RETRY = 'Run the command again to retry.';
