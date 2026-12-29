import * as vscode from 'vscode';
import { claimTrailerDisclosure, TRAILER_DISCLOSURE } from '@ordewell/core';
import type { ConfirmationRequest, IsolationBlockedChoice, MergePort } from '@ordewell/ui/host';
import { confirm } from './confirm';
import type { PlanManagerDeps } from './PlanManager';

/**
 * A dirty tree blocked an isolated run. The choice is the host's to offer: the
 * webview has no working modal (`window.confirm` is inert there), and stashing
 * is a change to the user's real tree, so it must be asked for in a modal that
 * names the alternatives.
 */
export async function handleIsolationBlocked(
  request: ConfirmationRequest<IsolationBlockedChoice>,
  deps: Pick<PlanManagerDeps, 'session' | 'chatProvider'>,
): Promise<void> {
  const choice = await confirm(request);
  try {
    if (choice === 'stash') await deps.session.continueWithStash();
    else if (choice === 'last_commit') await deps.session.continueFromLastCommit();
    else if (choice === 'shared_root') await deps.session.continueWithoutIsolation();
  } catch (err) {
    deps.chatProvider.showError(`Could not continue the run: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * The extension's side of Merge all (ADR-0020, ADR-0029): the in-process Session
 * as the command seam, and real modals to ask in. What to ask, and in which
 * order, lives in `@ordewell/ui/host`, shared with the desktop.
 */
export function mergePort(deps: Pick<PlanManagerDeps, 'session'>): MergePort {
  return {
    sessionId: () => deps.session.rootSessionId,
    handoff: () => deps.session.isolationView()?.handoff,
    isExecuting: () => deps.session.isExecuting,
    // The user's Merge all, through the command seam as the other controls are.
    mergeCall: () => async (yes) => {
      const merged = await deps.session.execute({ command: 'merge_all', ...yes }, { kind: 'user' });
      switch (merged.payload?.kind) {
        // A merge git stopped is an outcome the handoff card shows, not an error.
        case 'merge': return { kind: 'done' };
        case 'merge_hold': return { kind: 'held', hold: 'pastChecks', message: merged.message };
        case 'merge_beside_ops': return { kind: 'held', hold: 'besideOps', message: merged.message };
      }
      if (!merged.ok) throw new Error(merged.message);
      // Nothing left to merge (the run is merged and closed): information, not a fault.
      void vscode.window.showInformationMessage(merged.message);
      return { kind: 'done' };
    },
    trailerDisclosure: () => (claimTrailerDisclosure({ trailerOn: deps.session.runSettings().plannedWithTrailer }) ? TRAILER_DISCLOSURE : undefined),
    ask: confirm,
  };
}

/** Open the run's unified diff in a read-only editor tab rather than a temp file. */
export async function openDiff(diff: string): Promise<void> {
  if (!diff.trim()) {
    void vscode.window.showInformationMessage('The isolated run has no changes against its base ref.');
    return;
  }
  const doc = await vscode.workspace.openTextDocument({ content: diff, language: 'diff' });
  await vscode.window.showTextDocument(doc, { preview: false });
}
