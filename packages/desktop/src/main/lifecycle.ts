import { uiText } from '@ordewell/core/plan-utils';
import type { LiveRun } from './daemon/liveRuns';

/** What closing the last window does: a live run — or the user's tray choice — keeps the app, so its windows can come back to it. */
export function onLastWindowClosed(liveRuns: readonly LiveRun[] | undefined, platform: NodeJS.Platform, keepInTray = false): 'tray' | 'quit' | 'stay' {
  if (keepInTray) return platform === 'darwin' ? 'stay' : 'tray';
  if (liveRuns === undefined || liveRuns.length > 0) return 'tray';
  // A macOS app stays in the Dock with no window, as every app there does.
  return platform === 'darwin' ? 'stay' : 'quit';
}

export interface QuitPrompt {
  message: string;
  detail: string;
  confirmLabel: string;
}

/**
 * Whether quitting asks first, and what it says happens (ADR-0063 H5). With
 * the daemon this app started, quitting stops it and every run in it. With
 * one it attached to, the runs go on there: nothing is stopped. A terminal
 * running a process is asked about in the same dialog, since quitting ends it
 * (ADR-0062 G11); a terminal at its prompt has nothing to lose.
 */
export function quitPrompt(liveRuns: readonly LiveRun[] | undefined, owned: boolean, busyTerminals = 0): QuitPrompt | undefined {
  const terminals = busyTerminals === 1
    ? uiText('A terminal is running a process, and quitting ends it.')
    : uiText('{count} terminals are running a process, and quitting ends them.', { count: busyTerminals });
  const runs = runPrompt(liveRuns, owned);
  if (!runs) {
    return busyTerminals > 0
      ? { message: busyTerminals === 1 ? uiText('A terminal is running a process. Quit Ordewell?') : uiText('{count} terminals are running a process. Quit Ordewell?', { count: busyTerminals }), detail: terminals, confirmLabel: uiText('Quit') }
      : undefined;
  }
  return busyTerminals > 0 ? { ...runs, detail: `${runs.detail}\n\n${terminals}` } : runs;
}

/** Whether closing one window asks first: it ends that window's terminals, and a busy one has work to lose (ADR-0062 G11). */
export function closePrompt(busyTerminals: number): QuitPrompt | undefined {
  if (busyTerminals <= 0) return undefined;
  return {
    message: busyTerminals === 1 ? uiText('A terminal is running a process. Close this window?') : uiText('{count} terminals are running a process. Close this window?', { count: busyTerminals }),
    detail: busyTerminals === 1 ? uiText('Closing the window ends it.') : uiText('Closing the window ends them.'),
    confirmLabel: uiText('Close'),
  };
}

/**
 * A window's `close` handler that holds the close while `ask` waits for an
 * answer, and closes once it is yes. `ask` answers undefined when there is
 * nothing to ask. A close made by the yes is let through, and a click while
 * the question is up asks nothing more.
 */
export function guardClose(
  ask: () => Promise<boolean> | undefined,
  close: () => void,
): (event: { preventDefault(): void }) => void {
  let asking = false;
  let agreed = false;
  return (event) => {
    if (agreed) return;
    if (asking) { event.preventDefault(); return; }
    const answer = ask();
    if (!answer) return;
    event.preventDefault();
    asking = true;
    void answer.then((yes) => {
      asking = false;
      if (!yes) return;
      agreed = true;
      close();
    }, () => { asking = false; });
  };
}

/**
 * The runs quitting cuts: an owned daemon's own, which its shutdown saves as
 * they stand for Resume run to go on with (ADR-0081). An attached daemon's go
 * on, and so does a run another host holds, whoever owns this daemon (H5).
 */
export function runsQuitStops(liveRuns: readonly LiveRun[] | undefined, owned: boolean): LiveRun[] {
  return owned && liveRuns ? liveRuns.filter((run) => !run.elsewhere) : [];
}

const inProgress = (count: number): string => (count === 1 ? uiText('A run is') : count > 1 ? uiText('{count} runs are', { count }) : uiText('A run may be'));
/** The runs by name, or, with none to name because none could be read, that. */
const named = (runs: readonly LiveRun[]): string => (runs.length > 0
  ? runs.map((run) => `• ${run.goal} (${run.workspace})`).join('\n')
  : uiText('Ordewell could not check the daemon for runs.'));

function runPrompt(liveRuns: readonly LiveRun[] | undefined, owned: boolean): QuitPrompt | undefined {
  if (liveRuns !== undefined && liveRuns.length === 0) return undefined;
  const stops = runsQuitStops(liveRuns, owned);
  if (owned && (liveRuns === undefined || stops.length > 0)) {
    const goesOn = liveRuns?.filter((run) => run.elsewhere) ?? [];
    const elsewhere = goesOn.length === 0 ? '' : `\n\n${goesOn.length === 1 ? uiText('Another host holds this one, so it goes on:') : uiText('Another host holds these, so they go on:')}\n${named(goesOn)}`;
    return {
      message: uiText(stops.length === 1 ? '{runs} in progress. Quit and stop it?' : '{runs} in progress. Quit and stop them?', { runs: inProgress(stops.length) }),
      detail: `${named(stops)}\n\n${uiText('Quitting stops the daemon this app started, and its runs with it.')}${elsewhere}`,
      confirmLabel: uiText('Stop and quit'),
    };
  }
  const runs = liveRuns ?? [];
  // Owned with nothing of its own to stop: every run named is another host's.
  const why = owned
    ? runs.length === 1 ? uiText('Another host holds it, so it goes on.') : uiText('Another host holds them, so they go on.')
    : uiText('The daemon was already running when this app connected, so it keeps running and the runs go on.');
  return {
    message: uiText('{runs} in progress. Quit Ordewell?', { runs: inProgress(runs.length) }),
    detail: `${named(runs)}\n\n${why} ${uiText('Reopen Ordewell, or use the CLI, to follow them.')}`,
    confirmLabel: uiText('Quit'),
  };
}

/**
 * Whether [Restart to update] asks first, and what it says stops (ADR-0063
 * H9). Restarting is quitting and coming back on the new version, so it stops
 * what quitting stops: an owned daemon's runs, whose running tasks stop with
 * them, and every terminal's process.
 */
export function restartPrompt(liveRuns: readonly LiveRun[] | undefined, owned: boolean, busyTerminals = 0): QuitPrompt | undefined {
  const terminals = busyTerminals === 1
    ? uiText('A terminal is running a process, and restarting ends it.')
    : uiText('{count} terminals are running a process, and restarting ends them.', { count: busyTerminals });
  const runs = restartRuns(liveRuns, owned);
  if (!runs) {
    return busyTerminals > 0
      ? { message: busyTerminals === 1 ? uiText('A terminal is running a process. Restart to update?') : uiText('{count} terminals are running a process. Restart to update?', { count: busyTerminals }), detail: terminals, confirmLabel: uiText('Restart') }
      : undefined;
  }
  return busyTerminals > 0 ? { ...runs, detail: `${runs.detail}\n\n${terminals}` } : runs;
}

function restartRuns(liveRuns: readonly LiveRun[] | undefined, owned: boolean): QuitPrompt | undefined {
  if (liveRuns !== undefined && liveRuns.length === 0) return undefined;
  const stops = runsQuitStops(liveRuns, owned);
  if (owned && (liveRuns === undefined || stops.length > 0)) {
    const one = stops.length <= 1;
    return {
      message: uiText(one ? '{runs} in progress. Stop it and restart to update?' : '{runs} in progress. Stop them and restart to update?', { runs: inProgress(stops.length) }),
      detail: `${named(stops)}\n\n${uiText('Restarting stops the daemon this app started, and its running tasks stop with it.')}`,
      confirmLabel: uiText('Stop and restart'),
    };
  }
  const runs = liveRuns ?? [];
  const why = owned
    ? runs.length === 1 ? uiText('Another host holds it, so it goes on.') : uiText('Another host holds them, so they go on.')
    : uiText('The daemon was already running when this app connected, so it keeps running and the runs go on.');
  return {
    message: uiText('{runs} in progress. Restart to update?', { runs: inProgress(runs.length) }),
    detail: `${named(runs)}\n\n${why}`,
    confirmLabel: uiText('Restart'),
  };
}

/** [Restart to update]'s steps once the person has agreed. */
export interface UpdateHandOver {
  /** Stop what the app owns, as quitting does: its runs, its terminals, its daemon. */
  shutDown(): Promise<void>;
  /** Hand over to the updater, which quits into the installer; settles only if the app is still running after it. */
  install(): Promise<void>;
  /** Bring back what an open app cannot do without: its daemon. */
  resume(): Promise<void>;
}

/**
 * [Restart to update] (ADR-0063 H9). The daemon stops before the hand-over,
 * not in the quit the updater starts: on Windows the installer ends every
 * process of the app about a second after it starts (electron-builder's
 * allowOnlyOneInstallerInstance.nsh), the daemon's included, and a run cut
 * off there records a crash, not a stop. An install that fails, or never
 * quits the app, leaves it open, so the daemon comes back rather than leaving
 * a window whose every request fails.
 */
export async function restartIntoUpdate(steps: UpdateHandOver): Promise<void> {
  await steps.shutDown();
  await steps.install();
  await steps.resume();
}
