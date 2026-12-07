/**
 * When a daemon that outlives its TUI goes (ADR-0084 M7): once nothing uses
 * it, which is no client at it and no work under way. Judged at two polls in a
 * row, so a moment between a run's end and the planner turn it wakes, or
 * between a client's two connections, does not end it. Polls are counted
 * rather than timed, so a machine that slept does not read the sleep as idle.
 */
export const IDLE_POLL_MS = 5000;
const IDLE_POLLS = 2;

export function exitWhenIdle({ inUse, exit }: { inUse(): boolean; exit(): void }): void {
  let idle = 0;
  const poll = setInterval(() => {
    idle = inUse() ? 0 : idle + 1;
    if (idle < IDLE_POLLS) return;
    clearInterval(poll);
    exit();
  }, IDLE_POLL_MS);
}
