import { describe, expect, it, vi } from 'vitest';
import type { SurfacePlan } from '@ordewell/core';
import type { SessionSocket } from '../../apiClient';
import { runEffect, type EffectDeps, type OrdewellApi } from '../effects';

/*
 * A session the user opens in the TUI tells the daemon so, which sets its
 * lastOpenedAt for every surface's list; a reload the TUI makes on its own
 * (a rejoin after the daemon came back) is no open and says nothing.
 */

const PLAN = { tasks: [], conversationHistory: [] } as unknown as SurfacePlan;

function deps(): Omit<EffectDeps, 'api'> & { api: OrdewellApi & Record<string, ReturnType<typeof vi.fn>> } {
  return {
    api: {
      adoptSession: vi.fn(async () => ({ plan: PLAN, goal: 'Plan B' })),
      recordSessionOpen: vi.fn(async () => ({ lastOpenedAt: '2026-12-11T09:00:00.000Z' })),
      getSettings: vi.fn(async () => ({})),
      getRunners: vi.fn(async () => ({ runners: [] })),
      followSession: vi.fn(() => ({ ready: Promise.resolve(true), ended: new Promise(() => {}), close: () => {} }) as SessionSocket),
    } as unknown as OrdewellApi,
    workspace: '/ws',
    port: 3742,
    dispatch: () => {},
    newSessionId: () => 'session-new',
    setEnvVar: () => {},
    saveAutonomy: () => ({ overridden: false }),
    setMouseCapture: () => {},
    hasBin: () => true,
    pipeToClipboard: () => {},
    writeTerminal: () => {},
    reviveDaemon: vi.fn().mockResolvedValue(true),
    login: async () => ({ kind: 'exited' as const, code: 0 }),
    exit: () => {},
  } as unknown as Omit<EffectDeps, 'api'> & { api: OrdewellApi & Record<string, ReturnType<typeof vi.fn>> };
}

describe('opening a session in the TUI', () => {
  it('records the open with the daemon once the session is loaded', async () => {
    const d = deps();
    await runEffect({ type: 'loadSession', sessionId: 'B' }, d);
    await vi.waitFor(() => expect(d.api.recordSessionOpen).toHaveBeenCalledWith('B', '/ws'));
  });

  it('records nothing for a rejoin it made itself', async () => {
    const d = deps();
    await runEffect({ type: 'loadSession', sessionId: 'B', rejoined: true }, d);
    await Promise.resolve();
    expect(d.api.adoptSession).toHaveBeenCalled();
    expect(d.api.recordSessionOpen).not.toHaveBeenCalled();
  });

  it('says, once it is loaded, that a trimmed session\'s logs were removed after inactivity', async () => {
    const d = deps();
    const said: unknown[] = [];
    d.dispatch = (action) => { said.push(action); };
    vi.mocked(d.api.adoptSession).mockResolvedValue({ plan: PLAN, goal: 'Plan B', trimmedAt: '2026-12-01T00:00:00.000Z' });

    await runEffect({ type: 'loadSession', sessionId: 'B' }, d);

    expect(said).toContainEqual(expect.objectContaining({ type: 'notice', message: 'Loaded "Plan B". Logs removed after a period of inactivity.' }));
  });

  it('loads the session all the same when the daemon cannot record the open', async () => {
    const d = deps();
    vi.mocked(d.api.recordSessionOpen).mockRejectedValue(new Error('404'));
    await expect(runEffect({ type: 'loadSession', sessionId: 'B' }, d)).resolves.toBeUndefined();
  });
});
