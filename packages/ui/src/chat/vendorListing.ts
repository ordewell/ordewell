/*
 * How the chat words an API provider's model list that did not load: the
 * provider named, the cause in the host's plain words (which carry the advice
 * to check the key or base URL only where those are the likely cause), and,
 * where the last good list is offered meanwhile, since when (ADR-0040).
 */

/** The providers whose list failed, the planner's own first, so the warning that matters most is on top. */
export function vendorListingFailures(errors: Record<string, string>, planner: string): Array<[string, string]> {
  const entries = Object.entries(errors);
  return [...entries.filter(([p]) => p === planner), ...entries.filter(([p]) => p !== planner)];
}

/** When a list was loaded, as a person reads it: the time today, else the day and time. */
export function loadedWhen(at: number, now = Date.now()): string {
  const date = new Date(at);
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return new Date(now).toDateString() === date.toDateString() ? time : `${date.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${time}`;
}

const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

/** One provider's warning: what failed and why, and whether the list shown is the last one held. */
export function vendorListingWarning(label: string, message: string, staleSince: number | undefined, now = Date.now()): string {
  return staleSince === undefined
    ? `⚠ Couldn't load models for ${label}: ${sentence(message)}`
    : `⚠ Showing ${label}'s model list from ${loadedWhen(staleSince, now)}: reloading it failed: ${sentence(message)}`;
}
