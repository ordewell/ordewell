/** One runner switched, as a click asked for it. */
export interface RunnerSwitch {
  id: string;
  enabled: boolean;
}

/**
 * The runner list of a session the daemon does not hold yet (ADR-0086): a
 * toggle made before the first message has no session to be saved in, and
 * writing it as the daemon's default would change the new session of every
 * other window. So this window keeps it, shows it over the default, and the
 * first message starts the session with it, as a planner pick is held
 * (ADR-0085).
 *
 * It holds the switches made, not a copy of the list they were made on, so a
 * runner whose probe had not answered yet, or an account added meanwhile, keeps
 * the default's state until the user switches it. One instance belongs to one
 * new session: once the daemon holds that session its later switches go to the
 * daemon, and once the window left it unsent they go nowhere.
 */
export class HeldRunnerList {
  private readonly switches = new Map<string, boolean>();
  /** The switches the first message carried, once it was sent; what was switched after it is still owed to the session. */
  private carried: ReadonlyMap<string, boolean> | null = null;
  private stage: 'holding' | 'released' | 'dropped' = 'holding';

  /** Whether anything was switched: with nothing, the first message sends no list and the session takes the default. */
  get switched(): boolean {
    return this.switches.size > 0;
  }

  /** The session exists on the daemon now: a switch is written there. */
  get released(): boolean {
    return this.stage === 'released';
  }

  /** The window left the session unsent: a switch has no session to go to. */
  get dropped(): boolean {
    return this.stage === 'dropped';
  }

  /** Whether the first message has been sent, and the session may be on the daemon by now. */
  get sent(): boolean {
    return this.carried !== null;
  }

  /** Switch one runner; the newest switch of it stands. */
  toggle(runnerId: string, enabled: boolean): void {
    this.switches.delete(runnerId);
    this.switches.set(runnerId, enabled);
  }

  /** One runner switched on the session directly since: what is held for it is older, and is owed no longer. */
  forget(runnerId: string): void {
    this.switches.delete(runnerId);
  }

  /** The default's enabled runners with every switch applied: what the first message starts the session with. */
  listOver(enabledByDefault: readonly string[]): string[] {
    const list = new Set(enabledByDefault);
    for (const [id, enabled] of this.switches) {
      if (enabled) list.add(id);
      else list.delete(id);
    }
    return [...list];
  }

  /** The first message carries the switches made so far. */
  send(): void {
    this.carried = new Map(this.switches);
  }

  /** The first message never reached a session: the switches are still only held here. */
  unsend(): void {
    this.carried = null;
  }

  /**
   * The daemon holds the session now: what was switched since the first
   * message (all of it, when that message carried none) is owed to it.
   */
  release(): RunnerSwitch[] {
    if (this.stage !== 'holding') return [];
    const carried = this.carried;
    this.stage = 'released';
    return [...this.switches]
      .filter(([id, enabled]) => carried?.get(id) !== enabled)
      .map(([id, enabled]) => ({ id, enabled }))
      // Switch-ons first: written one at a time, and the daemon refuses to switch off the last runner on.
      .sort((a, b) => Number(b.enabled) - Number(a.enabled));
  }

  /** The window left the session unsent: its switches go with it. One the daemon holds already keeps taking them. */
  drop(): void {
    if (this.stage === 'released') return;
    this.stage = 'dropped';
    this.switches.clear();
    this.carried = null;
  }

  /** The daemon's rows for its default, each switched as held. */
  shownOn<T extends { id: string; enabled: boolean }>(rows: readonly T[]): T[] {
    return rows.map((row) => {
      const enabled = this.switches.get(row.id);
      return enabled === undefined || enabled === row.enabled ? row : { ...row, enabled };
    });
  }
}
