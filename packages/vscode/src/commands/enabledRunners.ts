import { installedPlannerAnswered, installedPlannerDetected, sameRunnerList, type LegacyPlanState, type RunnerId, type RunnerRegistry, type Session, type SettingsService } from '@ordewell/core';
import type { VsCodeConfig } from '../adapters/VsCodeConfig';

/** Where the list this window has on is read from. */
export interface WindowRunnerDeps {
  session: Pick<Session, 'enabledRunnerList'>;
  config: Pick<VsCodeConfig, 'enabledRunners'>;
}

/**
 * The runners on in this window (ADR-0086): its session's own list, and the
 * default in the settings file, read live, while the session holds none.
 */
export function windowRunners({ session, config }: WindowRunnerDeps): RunnerId[] {
  return session.enabledRunnerList() ?? config.enabledRunners;
}

/** What it takes to start a session on the default. */
export interface DefaultRunnerDeps {
  session: Pick<Session, 'chooseRunners'>;
  config: Pick<VsCodeConfig, 'enabledRunners'>;
  settingsService: Pick<SettingsService, 'getEnabledRunners'>;
}

/**
 * A session started afresh in this window takes the default saved as it is
 * now, and keeps it (ADR-0086). With nothing saved it holds no list, the one
 * of the session it replaces included, and follows the default computed from
 * what is installed, so an agent installed later still joins it.
 */
export function takeDefaultRunners(deps: DefaultRunnerDeps): void {
  deps.session.chooseRunners(deps.settingsService.getEnabledRunners());
}

/**
 * A saved session about to be adopted: one saved without a list takes the
 * default saved, and with none saved follows the computed one (ADR-0086). The list goes on the plan, which the session reads it
 * from, so the load saves it as it saves everything else. The session already
 * open keeps the list it holds.
 */
export function seedSavedRunners(
  deps: DefaultRunnerDeps & { session: Pick<Session, 'sessionId' | 'enabledRunnerList'> },
  plan: LegacyPlanState,
  sessionId: string | undefined,
): void {
  if (sessionId === deps.session.sessionId && deps.session.enabledRunnerList()) return;
  const saved = deps.settingsService.getEnabledRunners();
  if (saved) plan.enabledRunners ??= saved;
}

/** What it takes to keep a session on the default it followed before one was saved. */
export interface UnsavedDefaultDeps {
  session: Pick<Session, 'enabledRunnerList' | 'chooseRunners' | 'planState'>;
  config: Pick<VsCodeConfig, 'unsavedEnabledRunners'>;
  settingsService: Pick<SettingsService, 'getEnabledRunners'>;
}

/**
 * A default saved first by another window or surface must not change this
 * window's session (ADR-0086): one already started that holds no list was
 * following the default computed from what is installed, and keeps it, as the
 * daemon pins its own (`pinUnlistedSessions`). The settings watcher calls this,
 * and so does a message, which could beat the watcher to the file. A bare
 * welcome has started nothing, and a session it starts takes the saved default.
 */
export function keepUnsavedDefault(deps: UnsavedDefaultDeps): void {
  if (!followsUnsavedDefault(deps)) return;
  // The list it followed is what is installed, a guess until detection has answered.
  if (!installedPlannerAnswered()) {
    void installedPlannerDetected().then(() => keepUnsavedDefault(deps));
    return;
  }
  deps.session.chooseRunners(deps.config.unsavedEnabledRunners);
}

/** A started session with no list of its own, though a default has been saved since. */
export function followsUnsavedDefault({ session, settingsService }: Omit<UnsavedDefaultDeps, 'config'>): boolean {
  return Boolean(session.planState) && !session.enabledRunnerList() && settingsService.getEnabledRunners() !== undefined;
}

/**
 * The user sent a message in this window, which makes its session the one used
 * last (ADR-0086): a session holding no list takes the default saved, or goes
 * on following the computed one, and the default follows one that does. A settings file that refuses the write does not hold
 * the message up.
 */
export function userSpokeHere(deps: DefaultRunnerDeps & UnsavedDefaultDeps & {
  session: Pick<Session, 'sessionId'>;
  settingsService: Pick<SettingsService, 'updateEnabledRunners'>;
  log: (msg: string) => void;
}): void {
  if (followsUnsavedDefault(deps) && !installedPlannerAnswered()) {
    const { sessionId } = deps.session;
    // Only for the session spoken in: one opened meanwhile was sent nothing.
    void installedPlannerDetected().then(() => { if (deps.session.sessionId === sessionId) userSpokeHere(deps); });
    return;
  }
  keepUnsavedDefault(deps);
  const own = deps.session.enabledRunnerList();
  if (!own) return takeDefaultRunners(deps);
  // With nothing saved the default is the install probe's, which a message must not pin for every surface.
  const saved = deps.settingsService.getEnabledRunners();
  if (saved === undefined || sameRunnerList(own, saved)) return;
  try {
    deps.settingsService.updateEnabledRunners(() => own);
  } catch (err) {
    deps.log(`The default runners could not be saved: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * What both ways of changing the enabled runners need: the window's session,
 * the default in the settings file every surface shares, and the re-discovery
 * that tells this window what it now holds.
 */
export interface EnabledRunnerDeps extends WindowRunnerDeps, UnsavedDefaultDeps {
  config: Pick<VsCodeConfig, 'enabledRunners' | 'unsavedEnabledRunners'>;
  session: Pick<Session, 'enabledRunnerList' | 'chooseRunners' | 'planState'>;
  settingsService: Pick<SettingsService, 'updateEnabledRunners' | 'getEnabledRunners'>;
  sendRunnerAndModels: () => Promise<void>;
}

/** A change from a message also has to know which ids are runners at all. */
export interface EnableRunnerDeps extends EnabledRunnerDeps {
  runnerRegistry: Pick<RunnerRegistry, 'get'>;
}

/**
 * The user's change to this window: the session takes it, and the default a new
 * session starts from follows. The file is written first, so a save it refuses
 * leaves the session as it was.
 */
async function chooseEnabled(
  deps: EnabledRunnerDeps,
  change: (enabled: string[]) => string[],
): Promise<string[]> {
  // With no saved choice the defaults come from the install probe, so saving
  // before it answers would pin a list that predates the agents it found.
  await installedPlannerDetected();
  // A default another surface saved first, which this window's watcher has not
  // heard yet, must not become the base of this session's change.
  keepUnsavedDefault(deps);
  const chosen = deps.settingsService.updateEnabledRunners(
    (saved) => change(deps.session.enabledRunnerList() ?? saved ?? deps.config.enabledRunners),
  );
  deps.session.chooseRunners(chosen);
  await deps.sendRunnerAndModels();
  return chosen;
}

/** `enabled` without `runnerId`, unless no runner that exists would be left on. */
function without(deps: Pick<EnableRunnerDeps, 'runnerRegistry'>, enabled: string[], runnerId: RunnerId): string[] {
  const rest = enabled.filter((r) => r !== runnerId);
  // A list keeps the id of an account removed since, which runs nothing (ADR-0086).
  return rest.some((r) => deps.runnerRegistry.get(r)) ? rest : enabled;
}

/**
 * Set one runner on or off, from the chat header's Runners block. The request
 * names the state it wants rather than flipping one, so a repeated or stale
 * click cannot undo a newer choice, and an id no manifest names is refused so a
 * message cannot write one into the shared file. Switching off the last runner
 * left keeps it: an empty list leaves no runner to assign (ADR-0043), and only
 * the list as held now can say which is last.
 */
export async function setRunnerEnabled(deps: EnableRunnerDeps, runnerId: RunnerId, on: boolean): Promise<string[] | null> {
  if (!deps.runnerRegistry.get(runnerId)) return null;
  return chooseEnabled(deps, (enabled) => {
    if (on) return enabled.includes(runnerId) ? enabled : [...enabled, runnerId];
    return without(deps, enabled, runnerId);
  });
}

/**
 * Turn a runner on or off, from the command palette. The last runner left stays
 * on, as in {@link setRunnerEnabled}; `keptLast` says so.
 */
export async function toggleRunner(deps: EnableRunnerDeps, runnerId: RunnerId): Promise<{ enabled: string[]; keptLast: boolean }> {
  let keptLast = false;
  const chosen = await chooseEnabled(deps, (enabled) => {
    if (!enabled.includes(runnerId)) return [...enabled, runnerId];
    const rest = without(deps, enabled, runnerId);
    keptLast = rest === enabled;
    return rest;
  });
  return { enabled: chosen.filter((r) => deps.runnerRegistry.get(r)), keptLast };
}

/**
 * Switch off a runner that is going away, a removed account's (ADR-0082), in
 * the default alone (ADR-0086): the last one too, since an id no manifest names
 * cannot stay on, as the daemon drops it. A session's own list keeps the id,
 * which is left out wherever the list is read.
 */
export async function dropRunner(deps: EnabledRunnerDeps, runnerId: RunnerId): Promise<void> {
  await installedPlannerDetected();
  deps.settingsService.updateEnabledRunners((saved) => (saved ?? deps.config.enabledRunners).filter((r) => r !== runnerId));
  await deps.sendRunnerAndModels();
}
