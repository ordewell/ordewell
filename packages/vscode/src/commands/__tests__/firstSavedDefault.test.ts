import { describe, it, expect, afterEach } from 'vitest';
import { resetInstalledPlanner } from '@ordewell/core';
import { keepUnsavedDefault, setRunnerEnabled, userSpokeHere, windowRunners } from '../enabledRunners';

const FOUND = ['claude-code', 'codex'];

/** Two windows over one settings file, nothing saved in it yet: each window's session is its own. */
function machine() {
  let saved: string[] | undefined;
  const settingsService = {
    getEnabledRunners: () => saved,
    updateEnabledRunners: (change: (s: string[] | undefined) => string[]) => (saved = change(saved)),
  };
  const config = {
    get enabledRunners() { return saved ?? FOUND; },
    unsavedEnabledRunners: FOUND,
  };
  const window = (started: boolean) => {
    let list: string[] | undefined;
    const session = {
      planState: started ? {} : null,
      enabledRunnerList: () => list && [...list],
      chooseRunners: (next: readonly string[] | undefined) => { list = next && [...next]; },
    };
    const deps = {
      session, config, settingsService,
      runnerRegistry: { get: (id: string) => (FOUND.includes(id) ? {} : undefined) },
      sendRunnerAndModels: async () => {},
      log: () => {},
    };
    return {
      deps,
      /** What this window's settings watcher does on hearing the file. */
      watcherHears: () => keepUnsavedDefault(deps as never),
      shows: () => windowRunners(deps as never),
    };
  };
  return { window, saved: () => saved };
}

describe('the first default saved in one window leaves another window\'s session alone (ADR-0086)', () => {
  afterEach(() => resetInstalledPlanner());

  it('keeps a started session on the installed default when another window toggles first', async () => {
    resetInstalledPlanner();
    const m = machine();
    const a = m.window(true);
    const b = m.window(true);
    userSpokeHere(b.deps as never);

    await setRunnerEnabled(a.deps as never, 'codex', false);
    b.watcherHears();

    expect(m.saved()).toEqual(['claude-code']);
    expect(b.shows()).toEqual(FOUND);
    expect(b.deps.session.enabledRunnerList()).toEqual(FOUND);
  });

  it('keeps it when the user sends there before the watcher hears the save, and the default follows that window', async () => {
    resetInstalledPlanner();
    const m = machine();
    const a = m.window(true);
    const b = m.window(true);

    await setRunnerEnabled(a.deps as never, 'codex', false);
    userSpokeHere(b.deps as never);

    expect(b.shows()).toEqual(FOUND);
    expect(m.saved()).toEqual(FOUND);
  });

  it('leaves a bare welcome following the default, which a session it starts takes', async () => {
    resetInstalledPlanner();
    const m = machine();
    const a = m.window(true);
    const b = m.window(false);

    await setRunnerEnabled(a.deps as never, 'codex', false);
    b.watcherHears();

    expect(b.deps.session.enabledRunnerList()).toBeUndefined();
    expect(b.shows()).toEqual(['claude-code']);
  });

  it('pins nothing while no default is saved', () => {
    const m = machine();
    const b = m.window(true);

    b.watcherHears();

    expect(b.deps.session.enabledRunnerList()).toBeUndefined();
  });
});
