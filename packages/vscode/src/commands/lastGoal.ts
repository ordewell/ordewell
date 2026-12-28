import { createWorktreeIsolation, findLastGoal, type LastGoal } from '@ordewell/core';
import { workspaceFolderRoot } from '../adapters/workspaceFolder';
import { liveRunSessionIds } from './sessionStatusWord';

/** The session of the open folder changed last, by the rule the daemon's `sessions.last` answers with; null with no folder open. */
export function lastGoalReader(config: Parameters<typeof createWorktreeIsolation>[0]['config']): () => Promise<LastGoal | null> {
  return async () => {
    const workspace = workspaceFolderRoot();
    if (workspace === undefined) return null;
    return findLastGoal(workspace, {
      isolation: createWorktreeIsolation({ config }),
      running: (sessionId) => liveRunSessionIds(workspace).has(sessionId),
    });
  };
}
