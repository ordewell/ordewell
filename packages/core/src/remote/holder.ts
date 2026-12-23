import { holderLives, leaseParts, parseLeaseRecord, type SessionLeaseRecord } from '../utils/leaseRecord';
import { parseSshTarget } from './sshArgs';
import { remoteJoin } from './paths';
import { parseHolderOutput, type RemoteShell } from './remoteShell';
import { sshProblem, type Ssh } from './ssh';
import { remoteShellForPath } from './windowsShell';

export type RemoteHolder =
  /** `record` is null when no live host holds the session; `token` is its daemon's, when that file could be read. */
  | { ok: true; record: SessionLeaseRecord | null; token?: string }
  /** The machine could not be asked, which says nothing of the session. */
  | { ok: false; message: string };

/**
 * Who holds a session on another machine (ADR-0084 M6): its lease file and the
 * holder's token, both read there over ssh, and judged live as `readLiveHolder`
 * judges one here, by that machine's own clock and processes.
 */
export async function readRemoteHolder(
  ssh: Ssh, target: string, workspace: string, sessionId: string, shell: RemoteShell = remoteShellForPath(workspace),
): Promise<RemoteHolder> {
  const parsed = parseSshTarget(target);
  if (!parsed.ok) return { ok: false, message: parsed.message };
  const lease = remoteJoin(workspace, leaseParts(sessionId).join('/'));
  const run = await ssh.run(parsed.target, shell.holder(lease), { timeoutMs: 30_000, command: shell.command });
  const answer = parseHolderOutput(run.stdout);
  if (answer.kind === 'unreadable') return { ok: false, message: sshProblem(parsed.target, run).message };
  if (answer.kind === 'none') return { ok: true, record: null };
  const record = parseLeaseRecord(answer.lease);
  if (!record || record.deleted || !holderLives(record, answer.now * 1000, () => answer.alive)) return { ok: true, record: null };
  return { ok: true, record, ...(answer.token !== undefined ? { token: answer.token } : {}) };
}
