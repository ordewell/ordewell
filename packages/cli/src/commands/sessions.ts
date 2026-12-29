import { expandSessionId, hasFlag, positionals, saveLastSession, readLastSession, workspaceOf } from '../utils';
import { ensureDaemon, resolvePort } from '../daemon';
import { ApiClient } from '../apiClient';
import { sessionAgeWords, sessionGoalPreview, sessionStatusWord } from '../utils/output';
import { deleteSessionQuestion, resolveDeleteId, SESSION_PREFIX } from '../utils/sessionDelete';
import { handleSessionsRestore, RESTORE_USAGE } from './sessionRestore';
import { handleSessionsFingerprint, handleSessionsTakeOver, TAKE_OVER_USAGE } from './sessionTakeOver';
import { askYesNo, fail, listedStatusWord } from './shared';

/** Where a test stands in for the person: whether one is at the keyboard, and their answer. */
export interface SessionsIo {
  interactive?: boolean;
  confirm?: (question: string) => Promise<boolean>;
}

const USAGE = `Usage: ordewell sessions list|load <id>|delete <id> [--discard-unmerged] [--workspace /path] [--json]\n       ${RESTORE_USAGE.replace(/^Usage: /, '')}\n       ${TAKE_OVER_USAGE}`;

/**
 * Named sessions come straight from core's sessionStore (via `/api/sessions`);
 * `load` just repoints the CLI's "last session" marker so `run`/`status`/task
 * commands target a past session.
 */
export async function handleSessions(subArgs: string[], injectedApi?: ApiClient, io: SessionsIo = {}): Promise<void> {
  const [action, identifier] = positionals(subArgs);
  // On the files themselves, with this machine's key: no daemon to start, and none may hold the session.
  if (action === 'restore') return handleSessionsRestore(subArgs);
  if (action === 'fingerprint') return handleSessionsFingerprint(subArgs);
  if (action === 'take-over') return handleSessionsTakeOver(subArgs);
  const workspace = workspaceOf(subArgs);
  const asJson = hasFlag(subArgs, '--json');

  const api = injectedApi || new ApiClient(await ensureDaemon(resolvePort(subArgs)), workspaceOf(subArgs));

  if (!action || action === 'list') {
    const sessions = await api.getSessions(workspace);
    if (asJson) {
      console.log(JSON.stringify(sessions, null, 2));
      return;
    }
    if (sessions.length === 0) {
      console.log(`No sessions found in ${workspace}.`);
      return;
    }
    const last = readLastSession(workspace);
    console.log(`${sessions.length} session(s) in ${workspace}:\n`);
    for (const s of sessions) {
      const marker = last?.sessionId === s.id ? '*' : ' ';
      console.log(`${marker} ${s.id}  ${sessionStatusWord(s).padEnd(13)}  ${String(s.taskCount).padStart(3)} tasks  ${s.createdAt.slice(0, 16)}  ${sessionGoalPreview(s.goal, 50)}`);
    }
    console.log('\n  * = current session. `ordewell sessions load <id>` to switch.');
    return;
  }

  if (action === 'load') {
    // `status` prints the tail of an id; load/delete must accept what it printed.
    const target = identifier ? expandSessionId(identifier, workspace) : undefined;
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
      console.error(`Failed to load session: ${(err as Error).message}`);
      process.exit(1);
      return;
    }
    const { meta } = session;
    saveLastSession(meta.id, meta.goal, meta.runners || [], workspace);
    console.log(`Loaded session ${meta.id} ("${sessionGoalPreview(meta.goal, 50)}"): ${meta.taskCount} tasks, status ${await listedStatusWord(api, meta, workspace)}.`);
    console.log("  `ordewell status` for detail, `ordewell run` to execute.");
    return;
  }

  if (action === 'delete') {
    if (!identifier) {
      console.error(USAGE);
      process.exit(1);
    }
    const target = await deleteTarget(api, identifier, workspace, io);
    try {
      // Without it, a session whose run holds work the user's branch lacks is refused, in the daemon's words.
      const result = await api.deleteSession(target, workspace, { discardUnmerged: hasFlag(subArgs, '--discard-unmerged') });
      if (!result.ok) {
        console.error(result.message ?? `No session "${target}" was found in ${workspace}.`);
        process.exit(1);
        return;
      }
      console.log(result.message ?? `Deleted session ${target}.`);
    } catch (err) {
      console.error(`Failed to delete session: ${(err as Error).message}`);
      process.exit(1);
    }
    return;
  }

  console.error(`Unknown sessions action: "${action}"`);
  console.error(USAGE);
  process.exit(1);
}

/**
 * The session `delete` acts on. Part of an id may have been meant as a row or a
 * task number, so what it matches is named and asked about first, as the
 * terminal app does; anything else is left for the daemon to accept or refuse.
 */
async function deleteTarget(api: ApiClient, typed: string, workspace: string, io: SessionsIo): Promise<string> {
  if (typed.startsWith(SESSION_PREFIX)) return typed;
  const sessions = await api.getSessions(workspace).catch((err: unknown) => fail(`Failed to delete session: ${(err as Error).message}`));
  const resolved = resolveDeleteId(typed, sessions.map((s) => s.id));
  if ('error' in resolved) fail(resolved.error);
  const session = sessions.find((s) => s.id === resolved.sessionId);
  if (!session || session.id === typed) return typed;

  const question = deleteSessionQuestion(session.id, session);
  if ('refusal' in question) fail(question.refusal);
  const named = `${session.id} ("${sessionGoalPreview(session.goal, 80)}", created ${sessionAgeWords(session.createdAt)})`;
  if (!(io.interactive ?? Boolean(process.stdin.isTTY))) {
    fail(
      `"${typed}" is only part of a session id: it matches ${named}. There is no terminal to confirm on, so nothing was deleted.`,
      `To delete it, run the command again with the full id and the same options: ordewell sessions delete ${session.id}`,
    );
  }
  if (!(await (io.confirm ?? askYesNo)(`"${typed}" matches ${named}. ${question.message}\nDelete it?`))) fail('Nothing was deleted.');
  return session.id;
}
