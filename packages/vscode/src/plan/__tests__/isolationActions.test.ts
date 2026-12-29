import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as vscode from 'vscode';
import { handleIsolationBlocked, mergePort } from '../isolation';
import { isolationBlockedConfirmation, MergeAll } from '@ordewell/ui/host';
import type { PlanManagerDeps } from '../PlanManager';

const showWarningMessage = vscode.window.showWarningMessage as unknown as ReturnType<typeof vi.fn>;

function deps() {
  const session = {
    continueWithStash: vi.fn().mockResolvedValue(undefined),
    continueWithoutIsolation: vi.fn().mockResolvedValue(undefined),
    continueFromLastCommit: vi.fn().mockResolvedValue(undefined),
    execute: vi.fn().mockResolvedValue({ ok: true, message: 'Merged the run\'s landed work into your branch. Tasks waiting at a merge gate for it can start.', payload: { kind: 'merge', result: { outcome: 'merged' } } }),
    planState: null,
    runSettings: vi.fn().mockReturnValue({ plannedWithTrailer: false }),
    isExecuting: false,
    isolationView: vi.fn().mockReturnValue(null),
  };
  const d = { session, chatProvider: { showError: vi.fn() } } as unknown as PlanManagerDeps;
  return { d, session };
}

/** The chat's Merge all over this host's port, so what the user sees in a modal is decided where the desktop's is. */
function mergeAll(d: PlanManagerDeps): Promise<boolean> {
  return new MergeAll(mergePort(d)).run();
}

it('asks for a Merge all once, however often it is pressed before it is answered', async () => {
  showWarningMessage.mockReset();
  let answer: (choice: string) => void = () => undefined;
  showWarningMessage.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
  const { d, session } = deps();
  const merging = new MergeAll(mergePort(d));
  const both = Promise.all([merging.run(), merging.run()]);
  await vi.waitFor(() => expect(showWarningMessage).toHaveBeenCalled());
  answer('Merge');
  expect(await both).toEqual([true, false]);
  expect(showWarningMessage).toHaveBeenCalledTimes(1);
  expect(session.execute).toHaveBeenCalledTimes(1);
});

describe('isolation_blocked host modal (ADR-0013)', () => {
  beforeEach(() => showWarningMessage.mockReset());

  it('offers stash, run-without-isolation and cancel in one modal', async () => {
    showWarningMessage.mockResolvedValue(undefined);
    const { d } = deps();
    await handleIsolationBlocked(isolationBlockedConfirmation('Tracked files have uncommitted changes.'), d);

    const [message, options, ...choices] = showWarningMessage.mock.calls[0] as unknown as [string, { modal?: boolean }, ...string[]];
    expect(message).toContain('uncommitted changes');
    expect(options).toMatchObject({ modal: true });
    expect(choices).toEqual(['Stash and continue', 'Run without isolation', 'Cancel']);
  });

  it('stashes and replays the parked run when asked', async () => {
    showWarningMessage.mockResolvedValue('Stash and continue');
    const { d, session } = deps();
    await handleIsolationBlocked(isolationBlockedConfirmation('blocked'), d);

    expect(session.continueWithStash).toHaveBeenCalledTimes(1);
    expect(session.continueWithoutIsolation).not.toHaveBeenCalled();
  });

  it('runs in the shared root when the user declines isolation', async () => {
    showWarningMessage.mockResolvedValue('Run without isolation');
    const { d, session } = deps();
    await handleIsolationBlocked(isolationBlockedConfirmation('blocked'), d);

    expect(session.continueWithoutIsolation).toHaveBeenCalledTimes(1);
    expect(session.continueWithStash).not.toHaveBeenCalled();
  });

  it('starts from the last commit when asked, where it is offered', async () => {
    showWarningMessage.mockResolvedValue('Start from my last commit');
    const { d, session } = deps();
    await handleIsolationBlocked(isolationBlockedConfirmation('You have uncommitted changes.', true), d);

    const [, options, ...choices] = showWarningMessage.mock.calls[0] as unknown as [string, { detail?: string }, ...string[]];
    expect(choices).toEqual(['Stash and continue', 'Start from my last commit', 'Run without isolation', 'Cancel']);
    expect(options.detail).toBe('Start from my last commit: your edits stay as they are, and the agents do not see them.');
    expect(session.continueFromLastCommit).toHaveBeenCalledTimes(1);
    expect(session.continueWithStash).not.toHaveBeenCalled();
    expect(session.continueWithoutIsolation).not.toHaveBeenCalled();
  });

  it('does nothing when the modal is dismissed', async () => {
    showWarningMessage.mockResolvedValue(undefined);
    const { d, session } = deps();
    await handleIsolationBlocked(isolationBlockedConfirmation('blocked'), d);

    expect(session.continueWithStash).not.toHaveBeenCalled();
    expect(session.continueWithoutIsolation).not.toHaveBeenCalled();
  });

  it('names a dirty group in the modal and stashes every repo when asked', async () => {
    showWarningMessage.mockResolvedValue('Stash and continue');
    const { d, session } = deps();
    const message = 'Tracked files have uncommitted changes in api, web, so tasks cannot run in isolated worktrees. Stash them, or run this plan without isolation.';
    await handleIsolationBlocked(isolationBlockedConfirmation(message), d);

    const [shown] = showWarningMessage.mock.calls[0] as unknown as [string];
    expect(shown).toContain('api, web');
    expect(session.continueWithStash).toHaveBeenCalledTimes(1);
    expect(session.continueWithoutIsolation).not.toHaveBeenCalled();
  });
});

describe('Merge all over this window\'s Session (ADR-0013)', () => {
  beforeEach(() => showWarningMessage.mockReset());

  it('does not merge without an explicit confirmation', async () => {
    showWarningMessage.mockResolvedValue(undefined);
    const { d, session } = deps();
    await mergeAll(d);

    expect(showWarningMessage).toHaveBeenCalledTimes(1);
    expect(session.execute).not.toHaveBeenCalled();
  });

  it('names the line it writes into the commit in the first confirmation on this machine, and not again (ADR-0030)', async () => {
    const { d, session } = deps();
    session.runSettings.mockReturnValue({ plannedWithTrailer: true });
    const asked = async (): Promise<string> => { await mergeAll(d); return String(showWarningMessage.mock.calls.at(-1)?.[0]); };
    expect(await asked()).toContain('This commit will end with Planned-with: Ordewell. `ordewell trailer off` removes it.');
    expect(await asked()).not.toContain('Planned-with');
  });

  it('merges only after the host confirms', async () => {
    showWarningMessage.mockResolvedValue('Merge');
    const { d, session } = deps();
    await mergeAll(d);

    expect(session.execute).toHaveBeenCalledTimes(1);
    expect(session.execute).toHaveBeenCalledWith({ command: 'merge_all' }, { kind: 'user' });
  });

  describe('past a check that has not passed (ADR-0055 D9)', () => {
    const ASKED = 'This merges work no check has passed: #2 "Check the subtree" has not.';
    const held = { ok: false, outcome: 'refused', message: ASKED, payload: { kind: 'merge_hold', checks: ['#2 "Check the subtree"'] } };
    const merged = { ok: true, message: 'Merged.', payload: { kind: 'merge', result: { outcome: 'merged' } } };

    it('asks again, naming the check, and sends the yes with the merge', async () => {
      showWarningMessage.mockResolvedValueOnce('Merge').mockResolvedValueOnce('Merge anyway');
      const { d, session } = deps();
      session.execute.mockResolvedValueOnce(held).mockResolvedValueOnce(merged);
      await mergeAll(d);

      expect(showWarningMessage).toHaveBeenCalledTimes(2);
      const [message, options, choice] = showWarningMessage.mock.calls[1] as unknown as [string, { modal?: boolean }, string];
      expect(message).toContain(ASKED);
      expect(options).toMatchObject({ modal: true });
      expect(choice).toBe('Merge anyway');
      expect(session.execute.mock.calls).toEqual([
        [{ command: 'merge_all' }, { kind: 'user' }],
        [{ command: 'merge_all', pastChecks: true }, { kind: 'user' }],
      ]);
    });

    it('merges nothing when the second question is dismissed, and shows no error', async () => {
      showWarningMessage.mockResolvedValueOnce('Merge').mockResolvedValueOnce(undefined);
      const { d, session } = deps();
      session.execute.mockResolvedValueOnce(held);
      await mergeAll(d);

      expect(session.execute).toHaveBeenCalledTimes(1);
    });
  });

  describe('beside a running ops task (ADR-0020)', () => {
    const PAST = 'This merges work no check has passed: #2 "Check the subtree" has not.';
    const BESIDE = 'Ops task #3 "Deploy" is running in your checkout. Merge all rewrites files there that it may be reading, building or committing: merge beside it only if it works outside your checkout.';
    const pastHeld = { ok: false, outcome: 'refused', message: PAST, payload: { kind: 'merge_hold', checks: ['#2 "Check the subtree"'] } };
    const opsHeld = { ok: false, outcome: 'refused', message: BESIDE, payload: { kind: 'merge_beside_ops', tasks: ['#3 "Deploy"'] } };
    const merged = { ok: true, message: 'Merged.', payload: { kind: 'merge', result: { outcome: 'merged' } } };

    it('asks each question in a modal dialog, naming the ops task, and sends every yes with the merge', async () => {
      showWarningMessage.mockResolvedValueOnce('Merge').mockResolvedValueOnce('Merge anyway').mockResolvedValueOnce('Merge anyway');
      const { d, session } = deps();
      session.execute.mockResolvedValueOnce(pastHeld).mockResolvedValueOnce(opsHeld).mockResolvedValueOnce(merged);
      await mergeAll(d);

      const [message, options] = showWarningMessage.mock.calls[2] as unknown as [string, { modal?: boolean }];
      expect(message).toContain(BESIDE);
      expect(options).toMatchObject({ modal: true });
      expect(session.execute.mock.calls).toEqual([
        [{ command: 'merge_all' }, { kind: 'user' }],
        [{ command: 'merge_all', pastChecks: true }, { kind: 'user' }],
        [{ command: 'merge_all', pastChecks: true, besideOps: true }, { kind: 'user' }],
      ]);
    });

    it('merges nothing when the question is dismissed', async () => {
      showWarningMessage.mockResolvedValueOnce('Merge').mockResolvedValueOnce(undefined);
      const { d, session } = deps();
      session.execute.mockResolvedValueOnce(opsHeld);
      await mergeAll(d);

      expect(session.execute).toHaveBeenCalledTimes(1);
    });
  });

  describe('what the seam answers that is not a merge', () => {
    it('shows a refusal in the seam\'s words, as an isolation action that failed', async () => {
      showWarningMessage.mockResolvedValue('Merge');
      const { d, session } = deps();
      session.execute.mockResolvedValue({ ok: false, outcome: 'refused', message: 'Merge all needs main checked out.' });
      await expect(mergeAll(d)).rejects.toThrow('Merge all needs main checked out.');
    });

    it('does not ask a question twice: a hold it already has a yes for is the seam\'s refusal', async () => {
      showWarningMessage.mockResolvedValueOnce('Merge').mockResolvedValue('Merge anyway');
      const { d, session } = deps();
      const held = { ok: false, outcome: 'refused', message: 'Still held.', payload: { kind: 'merge_hold', checks: ['#2'] } };
      session.execute.mockResolvedValue(held);
      await expect(mergeAll(d)).rejects.toThrow('Still held.');

      expect(showWarningMessage).toHaveBeenCalledTimes(2);
      expect(session.execute).toHaveBeenCalledTimes(2);
    });

    it('shows an ok answer with no result, a run already merged, as information and not an error', async () => {
      showWarningMessage.mockResolvedValue('Merge');
      const { d, session } = deps();
      session.execute.mockResolvedValue({ ok: true, message: 'Nothing to merge: the run is closed.' });
      await mergeAll(d);

      expect(vscode.window.showInformationMessage).toHaveBeenCalledWith('Nothing to merge: the run is closed.');
    });

  });

  const handoffOn = (...repos: [string, string | undefined][]) => ({
    tasks: {},
    handoff: {
      repos: repos.map(([path, baseBranch]) => ({ path, integrationBranch: 'ordewell/r1/integration', baseRef: 'aaa', ...(baseBranch ? { baseBranch } : {}), landed: [{ taskId: 't1', order: 1, title: 'One' }] })),
      landed: [{ taskId: 't1', order: 1, title: 'One' }],
    },
  });

  it('names the branch it lands on and the rule that it must be checked out, as the terminal does', async () => {
    showWarningMessage.mockResolvedValue(undefined);
    const { d, session } = deps();
    session.isolationView.mockReturnValue(handoffOn(['.', 'main']));
    await mergeAll(d);

    const [message] = showWarningMessage.mock.calls[0] as unknown as [string];
    expect(message).toContain('into main.');
    expect(message).toContain('Nothing is merged unless main is checked out.');
  });

  it('names each repo of a group, mid-run as well', async () => {
    showWarningMessage.mockResolvedValue(undefined);
    const { d, session } = deps();
    session.isolationView.mockReturnValue(handoffOn(['api', 'main'], ['web', 'develop']));
    session.isExecuting = true;
    await mergeAll(d);

    const [message] = showWarningMessage.mock.calls[0] as unknown as [string];
    expect(message).toContain('into each of api (main), web (develop).');
    expect(message).toContain('Nothing is merged unless each repository it merges into is on the branch it started on.');
  });

  it('keeps saying the checked-out branch when the run holds no handoff to read it from', async () => {
    showWarningMessage.mockResolvedValue(undefined);
    const { d } = deps();
    await mergeAll(d);

    const [message] = showWarningMessage.mock.calls[0] as unknown as [string];
    expect(message).toContain('into the branch you have checked out.');
  });
});
