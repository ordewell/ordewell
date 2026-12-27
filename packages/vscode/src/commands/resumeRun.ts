import { uiText } from '@ordewell/core/plan-utils';
import type * as vscode from 'vscode';
import { resumeOwed, type CommandOutcome, type Session } from '@ordewell/core';
import type { ChatViewProvider } from '../providers/ChatViewProvider';
import { admitWorkspaceFolder } from '../adapters/workspaceFolder';

/** The terminal UI's note for a session opened from disk, naming this window's control. */
const OWES_RESUME_NOTE = 'Work was left when the run stopped. Resume run lands or continues it, and lists what is left for you.';
const RESUME_RUN = 'Resume run';

export interface ResumeRunDeps {
  session: Session;
  chatProvider: Pick<ChatViewProvider, 'clearIsolationHandoff'>;
  persistState: () => void;
  log: (msg: string) => void;
}

/** Whether Resume run has anything owed to land, continue or list, by the rule the other surfaces use (ADR-0081). */
export function runToResume(session: Pick<Session, 'planTasks'>): boolean {
  return resumeOwed(session.planTasks);
}

/** Sets the key the palette's `when` clause reads, each time what the session owes changes. */
export function resumeRunContext(vscodeApi: typeof vscode, session: () => Pick<Session, 'planTasks'>): () => void {
  let shown: boolean | undefined;
  return () => {
    const owed = runToResume(session());
    if (owed === shown) return;
    shown = owed;
    void vscodeApi.commands.executeCommand('setContext', 'ordewell.runToResume', owed);
  };
}

/** The user's Resume run, through the command seam: what it lands, continues, starts and leaves is core's to decide. */
export async function resumeRun(vscodeApi: typeof vscode, deps: ResumeRunDeps): Promise<void> {
  // A run starts runners in the project and saves the session there.
  if (!admitWorkspaceFolder()) return;
  // With nothing owed `resume_run` would start the plan as Execute does, which is not what was asked.
  if (!runToResume(deps.session)) {
    void vscodeApi.window.showInformationMessage(uiText('Nothing was left to resume.'));
    return;
  }
  let outcome: CommandOutcome;
  try {
    outcome = await deps.session.execute({ command: 'resume_run' }, { kind: 'user' });
  } catch (err) {
    void vscodeApi.window.showErrorMessage(`Resume run failed: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  deps.log(`Resume run: ${outcome.message}`);
  deps.persistState();
  if (outcome.payload?.kind !== 'resume') {
    void vscodeApi.window.showWarningMessage(outcome.message);
    return;
  }
  const { continued, started, left, blocked } = outcome.payload.result;
  // A start reopens the run whose cards its last end left up.
  if (continued.length + started.length > 0) deps.chatProvider.clearIsolationHandoff();
  if (left.length > 0 || blocked) void vscodeApi.window.showWarningMessage(outcome.message);
  else void vscodeApi.window.showInformationMessage(outcome.message);
}

/** The offer after a reload: nothing is resumed without the user's click. */
export async function offerResumeRun(vscodeApi: typeof vscode, deps: ResumeRunDeps): Promise<void> {
  if (!runToResume(deps.session)) return;
  const offered = deps.session.sessionId;
  if (await vscodeApi.window.showInformationMessage(uiText(OWES_RESUME_NOTE), uiText(RESUME_RUN)) !== uiText(RESUME_RUN)) return;
  // The notification outlives the session it spoke of: a yes is no answer about the next one.
  if (deps.session.sessionId !== offered) return;
  await resumeRun(vscodeApi, deps);
}
