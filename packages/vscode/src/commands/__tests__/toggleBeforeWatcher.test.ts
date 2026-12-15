import { describe, it, expect, afterEach } from 'vitest';
import { resetInstalledPlanner } from '@ordewell/core';
import { keepUnsavedDefault, setRunnerEnabled, toggleRunner, windowRunners } from '../enabledRunners';

const FOUND = ['claude-code', 'codex'];
const KNOWN = [...FOUND, 'opencode'];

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
      runnerRegistry: { get: (id: string) => (KNOWN.includes(id) ? {} : undefined) },
      sendRunnerAndModels: async () => {},
      log: () => {},
    };
    return {
      deps,
      /** What this window's settings watcher does on hearing the file, after its fs event and 50 ms debounce. */
      watcherHears: () => keepUnsavedDefault(deps as never),
      shows: () => windowRunners(deps as never),
    };
  };
  return { window, saved: () => saved };
}

describe('a toggle made before the watcher hears another window\'s first saved default (ADR-0086)', () => {
  afterEach(() => resetInstalledPlanner());

  it('builds a pill toggle on the list the session showed, not on the other window\'s save', async () => {
    resetInstalledPlanner();
    const m = machine();
    const a = m.window(true);
    const b = m.window(true);
    expect(b.shows()).toEqual(FOUND);

    await setRunnerEnabled(a.deps as never, 'codex', false);
    // B's watcher has not fired yet: B switches opencode on in the gap.
    await setRunnerEnabled(b.deps as never, 'opencode', true);
    b.watcherHears();

    expect(a.deps.session.enabledRunnerList()).toEqual(['claude-code']);
    expect(b.deps.session.enabledRunnerList()).toEqual(['claude-code', 'codex', 'opencode']);
    expect(b.shows()).toEqual(['claude-code', 'codex', 'opencode']);
  });

  it('builds a palette toggle on the list the session showed, not on the other window\'s save', async () => {
    resetInstalledPlanner();
    const m = machine();
    const a = m.window(true);
    const b = m.window(true);

    await setRunnerEnabled(a.deps as never, 'codex', false);
    await toggleRunner(b.deps as never, 'opencode');
    b.watcherHears();

    expect(b.deps.session.enabledRunnerList()).toEqual(['claude-code', 'codex', 'opencode']);
  });

  it('still builds a bare welcome\'s toggle on the saved default, which a session it starts takes', async () => {
    resetInstalledPlanner();
    const m = machine();
    const a = m.window(true);
    const b = m.window(false);

    await setRunnerEnabled(a.deps as never, 'codex', false);
    await setRunnerEnabled(b.deps as never, 'opencode', true);

    expect(b.deps.session.enabledRunnerList()).toEqual(['claude-code', 'opencode']);
  });
});
