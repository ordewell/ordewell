import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { claimFirstRunFeedback, claimShareHint, SHARE_HINT, type ChildPlanEntry, type ExecutionSummary } from '@ordewell/core';
import type { WsEvent } from '../../apiClient';
import { runEffect, type EffectDeps, type OrdewellApi } from '../effects';
import { createInbound } from '../inbound';
import { initialState, reduce, type Action, type Effect } from '../reducer';
import type { TuiState } from '../state';
import { messagesOf } from './chat';

const NOTICE = 'How did it go? Ordewell is open source and built in the open, and feedback from a first run is what it needs most. '
  + 'Tell us how it went: /feedback · Star on GitHub: /star · Share this run: ordewell report';

const PASSED: ExecutionSummary = { total: 2, completed: 2, failed: 0, blocked: 0, skipped: 0 };
const SKIPPED: ExecutionSummary = { total: 2, completed: 1, failed: 0, blocked: 0, skipped: 1 };
const FAILED: ExecutionSummary = { total: 2, completed: 1, failed: 1, blocked: 0, skipped: 0 };

/** A run's end as the daemon says it, with whether it is one to ask about (core's `feedbackDue`). */
const concluded = (summary: ExecutionSummary, feedbackDue = true) => ({ type: 'run_concluded', summary, feedbackDue });
const MERGED = { type: 'isolation_merge', result: { outcome: 'merged' } };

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

describe('the first-run feedback notice in the terminal UI (ADR-0075)', () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-tui-feedback-'));
  });

  afterEach(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  /** The machine's real records, in a directory of the test's own. */
  const machine = (): boolean => claimFirstRunFeedback({ interactive: true, env: {}, stateDir });
  const hint = (workspace: string): boolean => claimShareHint({ workspace, interactive: true, env: {}, stateDir });

  it('is a line in the conversation once a run with a skipped task and merged work ends', async () => {
    const tui = terminalUi({ claimFirstRunFeedback: machine });
    await tui.hear(concluded(SKIPPED));
    expect(tui.lines()).toContain(NOTICE);
  });

  it.each<[string, Record<string, unknown>]>([
    ['with a task failed', concluded(FAILED, false)],
    ['with a skipped task and nothing merged', concluded(SKIPPED, false)],
  ])('says nothing, and asks nothing of the machine, at an end %s', async (_, event) => {
    const claim = vi.fn(machine);
    const tui = terminalUi({ claimFirstRunFeedback: claim });
    await tui.hear(event);
    expect(claim).not.toHaveBeenCalled();
    expect(tui.lines().join('\n')).not.toContain('/feedback');
  });

  it.each<[string, ExecutionSummary, boolean]>([
    ['every task passed', PASSED, true],
    ['a task was skipped', SKIPPED, false],
  ])('judges an older daemon\'s end, which says neither, by whether %s', async (_, summary, shown) => {
    const tui = terminalUi({ claimFirstRunFeedback: machine });
    await tui.hear({ type: 'run_concluded', summary });
    expect(tui.lines().includes(NOTICE)).toBe(shown);
  });

  it('is a line at the merge the person makes after the run ended', async () => {
    const tui = terminalUi({ claimFirstRunFeedback: machine });
    await tui.hear(concluded(SKIPPED, false));
    await tui.hear({ ...MERGED, feedbackDue: true });
    expect(tui.lines()).toContain(NOTICE);
  });

  it('says nothing at the run\'s first end, which a closing turn may still continue, only once that end stands', async () => {
    const tui = terminalUi({ claimFirstRunFeedback: machine });
    await tui.hear({ type: 'execution_complete', summary: PASSED });
    expect(tui.lines().join('\n')).not.toContain('/feedback');
    await tui.hear(concluded(PASSED));
    expect(tui.lines()).toContain(NOTICE);
  });

  it('is shown once on the machine: not at the second run, nor in another TUI', async () => {
    const first = terminalUi({ claimFirstRunFeedback: machine });
    await first.hear(concluded(SKIPPED));
    await first.hear(concluded(SKIPPED));
    expect(first.lines().filter((line) => line === NOTICE)).toHaveLength(1);

    const another = terminalUi({ claimFirstRunFeedback: machine });
    await another.hear(concluded(PASSED));
    expect(another.lines()).not.toContain(NOTICE);
  });

  it.each<[string, Record<string, unknown>[]]>([
    ['an automatic merge and the end that follows it', [MERGED, concluded(SKIPPED)]],
    ['a merge after the run ended', [{ ...MERGED, feedbackDue: true }]],
  ])('shows alone, without the hint to `ordewell report`, at %s', async (_, events) => {
    const tui = terminalUi({ claimFirstRunFeedback: machine, claimShareHint: hint });
    for (const event of events) await tui.hear(event);
    expect(tui.lines()).toContain(NOTICE);
    expect(tui.lines()).not.toContain(SHARE_HINT);
  });

  it('leaves the next merge to the hint once it has been shown', async () => {
    const tui = terminalUi({ claimFirstRunFeedback: machine, claimShareHint: hint });
    await tui.hear({ ...MERGED, feedbackDue: true });
    await tui.hear({ ...MERGED, feedbackDue: true });
    expect(tui.lines().filter((line) => line === NOTICE)).toHaveLength(1);
    expect(tui.lines().filter((line) => line === SHARE_HINT)).toHaveLength(1);
  });

  it('opens a browser only when an action is picked: /feedback the discussion, /star the repository', async () => {
    const openLink = vi.fn(async () => true);
    const tui = terminalUi({ claimFirstRunFeedback: machine, openLink });
    await tui.hear(concluded(PASSED));
    expect(openLink).not.toHaveBeenCalled();

    await tui.type('/feedback');
    expect(openLink).toHaveBeenLastCalledWith('https://github.com/ordewell/ordewell/discussions/115');
    expect(tui.lines().at(-1)).toBe('Opened https://github.com/ordewell/ordewell/discussions/115 in your browser.');

    await tui.type('/star');
    expect(openLink).toHaveBeenLastCalledWith('https://github.com/ordewell/ordewell');
    expect(openLink).toHaveBeenCalledTimes(2);
  });

  it('names the page to open by hand when no browser can be opened from this terminal', async () => {
    const tui = terminalUi({ openLink: async () => false });
    await tui.type('/star');
    expect(tui.lines().at(-1)).toBe('Could not open a browser from this terminal: open https://github.com/ordewell/ordewell yourself.');
  });

  it('waits for the run at the top: a child plan ending passed, on screen while its parent runs on, says nothing', () => {
    const root = initialState({ sessionId: 's1' });
    const inChild: TuiState = {
      ...initialState({ sessionId: 'c1' }),
      child: { entry: { id: 'c1', parentId: 's1' } as unknown as ChildPlanEntry, parent: root, reading: false, lost: false },
    };
    expect(reduce(inChild, { type: 'runConcluded', summary: PASSED, sessionId: 'c1' }).effects).toEqual([]);
    // The root's own end, heard while the child is on screen, is the run's.
    expect(reduce(inChild, { type: 'runConcluded', summary: PASSED, sessionId: 's1' }).effects).toEqual([{ type: 'firstRunFeedback' }]);
  });

  it('is not shown where another surface on the machine already showed it', async () => {
    // What the desktop app or VS Code leaves when it shows the notice first.
    expect(machine()).toBe(true);
    const tui = terminalUi({ claimFirstRunFeedback: machine });
    await tui.hear(concluded(PASSED));
    expect(tui.lines()).not.toContain(NOTICE);
  });
});
