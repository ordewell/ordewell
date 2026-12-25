import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { claimFirstRunFeedback, claimShareHint } from '@ordewell/core';
import type { WsEvent } from '../../apiClient';
import { runEffect, type EffectDeps, type OrdewellApi } from '../effects';
import { createInbound } from '../inbound';
import { initialState, type Action, type Effect, reduce } from '../reducer';
import type { TuiState } from '../state';
import { messagesOf } from './chat';

/**
 * One TUI as the daemon's stream drives it: a frame through the inbound
 * router, the reducer, and every effect it asks for run against the deps a
 * test hands it, as the runtime runs them.
 */
function terminalUi(over: Partial<EffectDeps>) {
  let state: TuiState = initialState({ sessionId: 's1' });
  const effects: Effect[] = [];
  const dispatch = (action: Action): void => {
    const step = reduce(state, action);
    state = step.state;
    effects.push(...step.effects);
  };
  const deps: EffectDeps = {
    api: {} as OrdewellApi,
    workspace: '/ws',
    port: 3742,
    dispatch,
    newSessionId: () => 'session-new',
    setEnvVar: () => {},
    saveAutonomy: () => ({ overridden: false }),
    setMouseCapture: () => {},
    login: async () => ({ kind: 'exited' as const, code: 0 }),
    writeTerminal: () => {},
    reviveDaemon: async () => true,
    exit: () => {},
    ...over,
  };
  const { receive } = createInbound(dispatch, 's1');
  let seq = 0;
  return {
    get state() { return state; },
    effects,
    /** A frame from the daemon, then every effect it led to, run to the end. */
    async hear(event: Record<string, unknown>): Promise<void> {
      receive({ ...event, stream: 'd1', seq: ++seq } as unknown as WsEvent);
      await settle();
    },
    async type(command: string): Promise<void> {
      for (const char of command) dispatch({ type: 'key', key: { name: 'char', char } });
      dispatch({ type: 'key', key: { name: 'enter' } });
      await settle();
    },
    lines: (): string[] => messagesOf(state).map((m) => m.text),
  };

  async function settle(): Promise<void> {
    while (effects.length > 0) await runEffect(effects.shift()!, deps);
  }
}

const HINT = 'Share this run: `ordewell report` writes a summary and an optional README badge.';

const MERGED = { type: 'isolation_merge', result: { outcome: 'merged' } };

describe('the one-time hint to `ordewell report` after a merge, in the terminal UI', () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-tui-share-hint-'));
    // A machine that has been asked for feedback: until then the hint waits (ADR-0075).
    claimFirstRunFeedback({ interactive: true, env: {}, stateDir });
  });

  afterEach(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  /** The machine's real record, in a directory of the test's own. */
  const machine = (workspace: string): boolean => claimShareHint({ workspace, interactive: true, env: {}, stateDir });

  it('is a line in the conversation once a run\'s work has been merged', async () => {
    const tui = terminalUi({ claimShareHint: machine });
    await tui.hear(MERGED);
    expect(tui.lines()).toContain(HINT);
  });

  it('is said once in a workspace: not at the next merge, nor in another TUI there', async () => {
    const first = terminalUi({ claimShareHint: machine });
    await first.hear(MERGED);
    await first.hear(MERGED);
    expect(first.lines().filter((line) => line === HINT)).toHaveLength(1);

    const another = terminalUi({ claimShareHint: machine });
    await another.hear(MERGED);
    expect(another.lines()).not.toContain(HINT);
  });

  it.each<[string, Record<string, unknown>]>([
    ['a merge that conflicted', { type: 'isolation_merge', result: { outcome: 'conflict', repo: '.' } }],
    ['a merge that was blocked', { type: 'isolation_merge', result: { outcome: 'blocked', blocked: [] } }],
    ['a run that passed but was not merged', { type: 'run_concluded', summary: { total: 1, completed: 1, failed: 0, blocked: 0, skipped: 0 } }],
  ])('says nothing, and asks nothing of the machine, for %s', async (_, event) => {
    const claim = vi.fn(machine);
    const tui = terminalUi({ claimShareHint: claim });
    await tui.hear(event);
    expect(claim).not.toHaveBeenCalled();
    expect(tui.lines().join('\n')).not.toContain('ordewell report');
  });

  it('asks about the workspace the terminal is in', async () => {
    const claim = vi.fn(() => true);
    const tui = terminalUi({ claimShareHint: claim, workspace: '/ws/app' });
    await tui.hear(MERGED);
    expect(claim).toHaveBeenCalledWith('/ws/app');
  });

  it('says nothing where the TUI is given no claim to make', async () => {
    const tui = terminalUi({});
    await tui.hear(MERGED);
    expect(tui.lines().join('\n')).not.toContain('ordewell report');
  });

  it('is never claimed by a headless command: it has no person at it', () => {
    expect(claimShareHint({ workspace: '/ws', interactive: false, env: {}, stateDir })).toBe(false);
    expect(fs.readdirSync(stateDir)).toEqual(['first-run-feedback.json']);
  });
});
