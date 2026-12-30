import { useSyncExternalStore } from 'react';
import { AlertTriangle, Check, GitMerge } from 'lucide-react';
import { AgentSettingsBadge, Badge, Icon } from '@ordewell/ui/design';
import type { RunTask } from '@ordewell/core';
import type { FrameApi } from '../../frame/api';
import { confirmWith, type WindowConfirmation } from '../../session/ConfirmDialog';
import { callDaemon, messageOf } from '../../session/daemon';
import type { DaemonHost } from '../../session/DaemonHost';
import { parsePreflight, preflightModel, repoName, stashPlan, type PreflightChoice, type PreflightRow } from './preflight';

/**
 * The command the checkout's changes (design slice 13) registers to put the
 * cursor in its commit box: Commit first hands over to it. Until it is
 * registered, Commit first only shows the Changes activity.
 */
export const FOCUS_COMMIT_COMMAND = 'checkout.focusCommit';

/** The ops tasks running in the checkout, by name: beside one, Stash is not offered (ADR-0020). */
export function opsRunning(tasks: readonly RunTask[]): string[] {
  return tasks.filter((t) => t.ops && t.status === 'in_progress').map((t) => `#${t.order} "${t.title}"`);
}

export type Ask = (request: WindowConfirmation<PreflightChoice>, body: JSX.Element) => Promise<PreflightChoice | null>;

function Repos({ rows }: { rows: PreflightRow[] }): JSX.Element {
  return (
    <ul className="changes-preflight" aria-label="Where it lands">
      {rows.map((row) => (
        <li key={row.repo} className="changes-preflight-repo">
          <div className="changes-preflight-line">
            <Icon icon={GitMerge} size={16} />
            <span className="changes-preflight-landing">Lands on <strong>{row.branch}</strong> in {repoName(row.repo)}</span>
            {row.overlap.length === 0 && !row.elsewhere && <Badge tone="passed" icon={Check}>clean</Badge>}
          </div>
          {row.elsewhere && <p className="changes-preflight-warning"><Icon icon={AlertTriangle} size={16} />Your checkout is on {row.elsewhere} now. Check out {row.branch} first: until then nothing is merged.</p>}
          {row.overlap.length > 0 && (
            <>
              <p className="changes-preflight-warning"><Icon icon={AlertTriangle} size={16} />Your uncommitted changes touch files this merge changes:</p>
              <ul className="changes-preflight-files" aria-label={`Your uncommitted files in ${repoName(row.repo)} the run also changed`}>
                {row.overlap.map((path) => <li key={path} title={path}><code>{path}</code> <AgentSettingsBadge path={path} /></li>)}
              </ul>
            </>
          )}
          {row.otherDirty && <p className="changes-preflight-other">Other uncommitted files stay as they are: the merge does not touch them.</p>}
        </li>
      ))}
    </ul>
  );
}

/** Gives back what a Stash choice set aside, each repo's by the stash it made (never the top of the shared stack). */
async function restore(api: FrameApi, stashes: Array<{ repo: string; sha: string }>): Promise<string[]> {
  const said: string[] = [];
  for (const { repo, sha } of stashes) {
    try {
      const answer = await callDaemon('git.stashPop', {}, { workspace: api.workspace, repo, stash: sha });
      if (answer.warning) said.push(answer.warning);
    } catch (error) {
      const message = messageOf(error);
      const stash = sha.slice(0, 12);
      // The daemon names the stash itself; a lost connection or an older daemon does not.
      said.push(`${repoName(repo)}: ${message}${message.includes(stash) ? '' : ` Your changes are kept in stash ${stash}.`}`);
    }
  }
  return said;
}

/**
 * The stashes Restore my changes gives back, per window, oldest first. A later
 * Stash and merge adds its own to them rather than taking the offer's place:
 * the offer lasts until the person restores (or the window closes; the stash
 * list in the Git view still has them).
 */
const unrestored = new WeakMap<FrameApi, Array<{ repo: string; sha: string }>>();

function offerRestore(api: FrameApi, made: Array<{ repo: string; sha: string }>, merged: boolean): void {
  const stashes = [...(unrestored.get(api) ?? []), ...made];
  unrestored.set(api, stashes);
  const close = api.showBanner({
    id: 'changes.restoreStash',
    tone: merged ? 'info' : 'warning',
    title: merged ? 'The run merged. Your uncommitted changes are stashed.' : 'The run did not merge. Your uncommitted changes are stashed.',
    ...(stashes.length > 1 ? { body: `Restore my changes gives back ${stashes.length === 2 ? 'both' : `all ${stashes.length}`} stashes, the oldest first.` } : {}),
    actions: [{
      label: 'Restore my changes',
      run: async () => {
        close();
        if (unrestored.get(api) === stashes) unrestored.delete(api);
        const problems = await restore(api, stashes);
        if (problems.length === 0) { api.announce('Your changes are restored.'); return; }
        api.showBanner({ id: 'changes.restoreStash', tone: 'warning', title: 'Some changes could not be restored as they were', body: problems.join('\n') });
      },
    }],
  });
}

/**
 * Commit first opens the commit box with the overlapping files staged (G8). A
 * file that will not stage is said, and the box opens regardless: committing
 * is still the person's to do, by hand.
 */
async function stageOverlap(api: FrameApi, plan: Array<{ repo: string; paths: string[] }>): Promise<void> {
  const problems: string[] = [];
  for (const { repo, paths } of plan) {
    try {
      await callDaemon('git.stage', {}, { workspace: api.workspace, repo, paths });
    } catch (error) {
      problems.push(`${repoName(repo)}: ${messageOf(error)}`);
    }
  }
  if (problems.length > 0) {
    api.showBanner({ id: 'changes.mergeAll', tone: 'warning', title: 'Your overlapping files could not be staged', body: problems.join('\n') });
  }
}

/**
 * Merge all, preflight first (ADR-0062 G8): the daemon names the user's
 * uncommitted files the run also changed, and the person chooses before
 * anything moves. A Stash sets aside only those files, under the message the
 * daemon gave, and the stash is restored by its own sha after the merge. The
 * answer is for the session the preflight was read for: once another is on
 * screen, nothing is stashed or merged for it. `shown` is false where `ask`
 * answers with no dialog, so nothing is taken as told to the person.
 */
export async function mergeAll(api: FrameApi, host: DaemonHost, ask: Ask = confirmWith, shown = true): Promise<void> {
  const { sessionId } = host;
  const open = asking.get(host) ?? new Set<string>();
  if (open.has(sessionId)) return;
  asking.set(host, open.add(sessionId));
  try {
    await askAndMerge(api, host, ask, shown);
  } finally {
    open.delete(sessionId);
  }
}

/** The sessions whose Merge all is being asked or carried out, by window: a second press, from any button, asks nothing more. */
const asking = new WeakMap<DaemonHost, Set<string>>();

async function askAndMerge(api: FrameApi, host: DaemonHost, ask: Ask, shown: boolean): Promise<void> {
  const { sessionId } = host;
  const left = () => host.sessionId !== sessionId;
  let model;
  let stashMessage: string;
  let plan: Array<{ repo: string; paths: string[] }>;
  try {
    const response = parsePreflight(await callDaemon('plans.mergePreflight', { sessionId, workspace: api.workspace }));
    if (left()) return;
    if (!response) throw new Error('The daemon sent a preflight this app cannot read.');
    const { state } = host.getSnapshot();
    model = preflightModel(response, state.run.handoff ?? state.run.runMerge, state.isExecuting, opsRunning(state.run.tasks));
    stashMessage = response.stashMessage;
    plan = stashPlan(response);
  } catch (error) {
    api.showBanner({ id: 'changes.mergeAll', tone: 'error', title: 'Merge all could not check your checkout', body: messageOf(error) });
    return;
  }

  const offersMerge = model.request.choices.some(({ id }) => id !== 'commit');
  const trailer = shown && offersMerge ? await host.trailerDisclosure() : undefined;
  if (left()) return;
  const detail = [model.request.detail, trailer].filter(Boolean).join('\n\n');
  const choice = await ask({ ...model.request, ...(detail ? { detail } : {}), link: { id: 'review', label: 'See the changes' } }, <Repos rows={model.rows} />);
  switch (choice) {
    case null:
      return;
    case 'review':
      api.showActivity('changes');
      return;
    case 'commit':
      await stageOverlap(api, plan);
      api.showActivity('changes');
      api.runCommand(FOCUS_COMMIT_COMMAND);
      return;
    case 'merge':
      if (left()) return;
      await host.mergeConfirmed();
      return;
    case 'stash': {
      if (left()) return;
      const stashes: Array<{ repo: string; sha: string }> = [];
      try {
        for (const { repo, paths } of plan) {
          const answer = await callDaemon('git.stash', {}, { workspace: api.workspace, repo, paths, message: stashMessage });
          if (answer.stash) stashes.push({ repo, sha: answer.stash.sha });
        }
      } catch (error) {
        // A merge over half the files set aside is not what was asked: put back what was taken, and stop.
        const problems = await restore(api, stashes);
        api.showBanner({ id: 'changes.mergeAll', tone: 'error', title: 'Merge all stopped: your changes could not be stashed', body: [messageOf(error), ...problems].join('\n') });
        return;
      }
      const merged = !left() && await host.mergeConfirmed();
      if (stashes.length > 0) offerRestore(api, stashes, merged);
      return;
    }
  }
}

/**
 * Stash and merge where a merge is held by the person's uncommitted changes
 * (a merge gate, or the notice of a Merge all that stopped): Merge all itself,
 * its preflight read again, the click standing for the Stash its dialog would
 * ask for. Nothing is stashed unless they clicked (ADR-0078 D3). Once nothing
 * is in the way it merges; where Stash is not offered now, it says why.
 */
export async function stashAndMerge(api: FrameApi, host: DaemonHost): Promise<void> {
  // One at a time per session: a second click would read the checkout the first has just cleared and merge again.
  if (stashMerging(host)) return;
  setStashMerging(host, true);
  try {
    await mergeAll(api, host, async (request) => {
      const offered = request.choices.map((c) => c.id);
      if (offered.includes('stash')) return 'stash';
      if (offered.includes('merge')) return 'merge';
      api.showBanner({ id: 'changes.mergeAll', tone: 'warning', title: 'Stash and merge is not offered now', body: request.detail ?? request.message });
      return null;
    }, false);
  } finally {
    setStashMerging(host, false);
  }
}

/** The sessions a Stash and merge runs in, and who redraws when one starts or ends. */
const running = new Set<DaemonHost>();
const listeners = new Set<() => void>();

function stashMerging(host: DaemonHost): boolean {
  return running.has(host);
}

function setStashMerging(host: DaemonHost, on: boolean): void {
  if (on) running.add(host);
  else running.delete(host);
  for (const listener of [...listeners]) listener();
}

function subscribeStashMerging(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/**
 * True while a Stash and merge runs in the session: every Stash and merge
 * button, and the Merge all of the items it would merge, wait for it, wherever
 * they are drawn (Needs you, the planner's inbox, a refusal).
 */
export function useStashMerging(host: DaemonHost): boolean {
  return useSyncExternalStore(subscribeStashMerging, () => stashMerging(host));
}
