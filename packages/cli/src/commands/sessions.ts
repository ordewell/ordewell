import { uiCount, uiText } from '@ordewell/core';
import { expandSessionId, hasFlag, positionals, saveLastSession, readLastSession, workspaceOf } from '../utils';
import { ensureDaemon, resolvePort } from '../daemon';
import { ApiClient } from '../apiClient';
import { sessionGoalPreview, sessionStatusWord } from '../utils/output';
import { handleSessionsRestore, RESTORE_USAGE } from './sessionRestore';
import { listedStatusWord } from './shared';

const USAGE = `${uiText('Usage:')} ordewell sessions list|load <id>|delete <id> [--discard-unmerged] [--workspace /path] [--json]\n       ${RESTORE_USAGE.replace(/^Usage: /, '')}`;

/**
 * Named sessions come straight from core's sessionStore (via `/api/sessions`);
 * `load` just repoints the CLI's "last session" marker so `run`/`status`/task
 * commands target a past session.
 */
export async function handleSessions(subArgs: string[], injectedApi?: ApiClient): Promise<void> {
  const [action, identifier] = positionals(subArgs);
  // On the files themselves, with this machine's key: no daemon to start, and none may hold the session.
  if (action === 'restore') return handleSessionsRestore(subArgs);
  const workspace = workspaceOf(subArgs);
  // `status` prints the tail of an id; load/delete must accept what it printed.
  const target = identifier ? expandSessionId(identifier, workspace) : undefined;
  const asJson = hasFlag(subArgs, '--json');

  const api = injectedApi || new ApiClient(await ensureDaemon(resolvePort(subArgs)), workspaceOf(subArgs));

  if (!action || action === 'list') {
    const sessions = await api.getSessions(workspace);
    if (asJson) {
      console.log(JSON.stringify(sessions, null, 2));
      return;
    }
    if (sessions.length === 0) {
      console.log(uiText('No sessions found in {workspace}.', { workspace }));
      return;
    }
    const last = readLastSession(workspace);
    console.log(`${uiText('{count} session(s) in {workspace}:', { count: sessions.length, workspace })}\n`);
    for (const s of sessions) {
      const marker = last?.sessionId === s.id ? '*' : ' ';
      console.log(`${marker} ${s.id}  ${sessionStatusWord(s).padEnd(13)}  ${uiCount(s.taskCount, 'task', 'tasks').padStart(9)}  ${s.createdAt.slice(0, 16)}  ${sessionGoalPreview(s.goal, 50)}`);
    }
    console.log('\n  ' + uiText('* = current session. `ordewell sessions load <id>` to switch.'));
    return;
  }

  if (action === 'load') {
    if (!target) {
      console.error(USAGE);
      process.exit(1);
    }
    let session;
    try {
      session = await api.getSession(target, workspace);
      // Adopt it on the server too — the marker alone only tells the CLI which
      // id to send; the daemon can execute a session only once it holds one.
      await api.adoptSession(target, workspace);
    } catch (err) {
      console.error(uiText('Failed to load session: {error}', { error: (err as Error).message }));
      process.exit(1);
      return;
    }
    const { meta } = session;
    saveLastSession(meta.id, meta.goal, meta.runners || [], workspace);
    console.log(uiText('Loaded session {id} ("{goal}"): {count} tasks, status {status}.', { id: meta.id, goal: sessionGoalPreview(meta.goal, 50), count: meta.taskCount, status: await listedStatusWord(api, meta, workspace) }));
    console.log('  ' + uiText('`ordewell status` for detail, `ordewell run` to execute.'));
    return;
  }

  if (action === 'delete') {
    if (!target) {
      console.error(USAGE);
      process.exit(1);
    }
    try {
      // Without it, a session whose run holds work the user's branch lacks is refused, in the daemon's words.
      const result = await api.deleteSession(target, workspace, { discardUnmerged: hasFlag(subArgs, '--discard-unmerged') });
      if (!result.ok) {
        console.error(result.message ?? uiText('No session "{id}" was found in {workspace}.', { id: target, workspace }));
        process.exit(1);
        return;
      }
      console.log(result.message ?? uiText('Deleted session {id}.', { id: target }));
    } catch (err) {
      console.error(uiText('Failed to delete session: {error}', { error: (err as Error).message }));
      process.exit(1);
    }
    return;
  }

  console.error(uiText('Unknown sessions action: "{action}"', { action }));
  console.error(USAGE);
  process.exit(1);
}
