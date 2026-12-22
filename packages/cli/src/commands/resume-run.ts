import { expandSessionId, flag, positionals, readLastSession, workspaceOf } from '../utils';
import type { ApiClient } from '../apiClient';
import { sessionGoalPreview } from '../utils/output';
import { resumeRunLines } from '../resumeRunView';
import { connect, fail } from './shared';

/**
 * Resume run (ADR-0081), the terminal counterpart of the TUI's `/resume-run`:
 * after Ordewell was stopped mid-run, land the work it owed, continue the tasks
 * it cut in their saved sessions and start the rest. A script or ops task it
 * cut is never run again by this: it is listed with the command to retry it.
 */
export async function handleResumeRun(subArgs: string[], injectedApi?: ApiClient): Promise<void> {
  const [positional] = positionals(subArgs);
  const named = positional ?? flag(subArgs, '--session-id');
  let sessionId = positional ? expandSessionId(positional, workspaceOf(subArgs)) : named;
  if (!sessionId) {
    const last = readLastSession(workspaceOf(subArgs));
    if (!last) fail('No session specified. Use `ordewell resume-run <session>` or run `ordewell plan` here first.');
    sessionId = last.sessionId;
    console.error(`Using last session: ${sessionId} ("${sessionGoalPreview(last.goal, 50)}")`);
  }

  const api = await connect(subArgs, injectedApi);
  let result;
  try {
    ({ result } = await api.resumeRun(sessionId));
  } catch (err) {
    fail(`Failed to resume the run: ${(err as Error).message}`);
  }
  // The session is named in the commands only when the user named it: the last one is the default there too.
  const retry = (ref: string): string => `ordewell retry ${ref}${named ? ` --session-id ${sessionId}` : ''}`;
  for (const line of resumeRunLines(result, { retry, resume: `ordewell resume-run${named ? ` ${sessionId}` : ''}` })) console.log(line);
  // A dirty checkout held the run it began: nothing of it started, and the command says so as `ordewell run` does.
  if (result.blocked) process.exit(1);
}
