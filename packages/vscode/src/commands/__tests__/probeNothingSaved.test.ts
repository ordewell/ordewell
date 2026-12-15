import { describe, it, expect, afterEach } from 'vitest';
import { resetInstalledPlanner } from '@ordewell/core';
import { userSpokeHere, windowRunners, takeDefaultRunners, seedSavedRunners } from '../enabledRunners';

function windowOver(found: string[], held?: string[]) {
  let list = held;
  const session = {
    sessionId: 's1',
    enabledRunnerList: () => list && [...list],
    chooseRunners: (n: readonly string[] | undefined) => { list = n && [...n]; },
  };
  return { session, config: { enabledRunners: found }, settingsService: { getEnabledRunners: () => undefined, updateEnabledRunners: () => { throw new Error('no write'); } } };
}

describe('nothing saved: a VS Code session follows the live default (ADR-0086)', () => {
  afterEach(() => resetInstalledPlanner());
  it('after the first message an agent installed later joins', () => {
    resetInstalledPlanner();
    const w = windowOver(['claude-code']);
    userSpokeHere({ ...w, log: () => {} } as never);
    w.config.enabledRunners = ['claude-code', 'codex'];
    expect(windowRunners(w as never)).toEqual(['claude-code', 'codex']);
  });
  it('after New Session an agent installed later joins', () => {
    resetInstalledPlanner();
    const w = windowOver(['claude-code']);
    takeDefaultRunners(w as never);
    w.config.enabledRunners = ['claude-code', 'codex'];
    expect(windowRunners(w as never)).toEqual(['claude-code', 'codex']);
  });
  it("New Session does not keep the left session's list", () => {
    resetInstalledPlanner();
    const w = windowOver([], ['codex']);
    takeDefaultRunners(w as never);
    expect(w.session.enabledRunnerList()).toBeUndefined();
  });
  it("New Session does not keep the left session's list once the probe found agents", () => {
    resetInstalledPlanner();
    const w = windowOver(['claude-code'], ['codex']);
    takeDefaultRunners(w as never);
    expect(windowRunners(w as never)).toEqual(['claude-code']);
    expect(w.session.enabledRunnerList()).toBeUndefined();
  });
  it('a saved session saved without a list is not pinned to the computed default on load', () => {
    resetInstalledPlanner();
    const w = windowOver(['claude-code']);
    const plan = {} as { enabledRunners?: string[] };
    seedSavedRunners(w as never, plan as never, 's2');
    expect(plan.enabledRunners).toBeUndefined();
  });
  it('with a default saved, New Session takes it', () => {
    const w = windowOver(['claude-code'], ['codex']);
    const saved = { ...w, settingsService: { ...w.settingsService, getEnabledRunners: () => ['opencode'] } };
    takeDefaultRunners(saved as never);
    expect(w.session.enabledRunnerList()).toEqual(['opencode']);
  });
});
