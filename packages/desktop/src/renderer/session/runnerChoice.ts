/**
 * The runner list of a session the daemon does not hold yet (ADR-0086): a
 * toggle made before the first message has no session to be saved in, and
 * writing it as the daemon's default would change the new session of every
 * other window. So this window keeps it, shows it in place of the default,
 * and the first message starts the session with it, as a planner pick is
 * held (ADR-0085).
 */
export class HeldRunnerList {
  private list: readonly string[] | null = null;
  private shownFirst: readonly string[] = [];

  /** What the first message sends as `enabledRunners`; null when nothing was toggled and the session takes the default. */
  get current(): readonly string[] | null {
    return this.list;
  }

  /** The default the first toggle was made on, which a session started without the held list took. */
  get base(): readonly string[] {
    return this.shownFirst;
  }

  /** Switch one runner, on the list shown when nothing is held yet. */
  toggle(shown: readonly string[], runnerId: string, enabled: boolean): readonly string[] {
    if (!this.list) this.shownFirst = [...shown];
    const base = this.list ?? shown;
    this.list = enabled ? [...new Set([...base, runnerId])] : base.filter((id) => id !== runnerId);
    return this.list;
  }

  clear(): void {
    this.list = null;
    this.shownFirst = [];
  }

  /** The daemon's rows for its default, each switched as the held list has it. */
  shownOn<T extends { id: string; enabled: boolean }>(rows: readonly T[]): T[] {
    const list = this.list;
    if (!list) return [...rows];
    return rows.map((row) => (row.enabled === list.includes(row.id) ? row : { ...row, enabled: list.includes(row.id) }));
  }
}

/** The runners whose state differs between two lists, each with the state `to` has it in. */
export function runnerChanges(from: readonly string[], to: readonly string[]): Array<{ id: string; enabled: boolean }> {
  return [
    ...to.filter((id) => !from.includes(id)).map((id) => ({ id, enabled: true })),
    ...from.filter((id) => !to.includes(id)).map((id) => ({ id, enabled: false })),
  ];
}
