import type { FrameApi, Unregister } from '../../frame/api';
import { callDaemon, messageOf } from '../../session/daemon';
import { windowStore } from '../../session/desktopHostEnv';
import { onCheckoutChange } from '../checkout/checkoutEvents';
import { readBranches, readRepos, type Branches } from '../git/gitData';
import { repoName } from './preflight';

/*
 * Restore my changes (ADR-0062 G8): the offer to give back what Ordewell
 * stashed for the person. A Stash and merge makes it at once, and opening the
 * project makes it again while such a stash is there, since a restart would
 * otherwise leave nothing that says where the edits went.
 */

export interface MadeStash { repo: string; sha: string }

const BANNER = 'changes.restoreStash';

/** Git's subject of a stash Ordewell made for the person: before a Merge all, or, up to 0.20.0, before an isolated run. */
const OWN_STASH = /^On (.+?): ordewell: (?:before Merge all of \S+|stashed before an isolated run)$/;

interface Offer {
  /** Oldest first. A later Stash and merge adds its own rather than taking the offer's place. */
  stashes: MadeStash[];
  title: string;
  close?: () => void;
  /** Tried already: what became of each was said, and only the next opening offers it again. */
  tried: Set<string>;
  /** Stash and merge, or Restore, is under way: nothing is offered over it. */
  busy: number;
  /** The reads of the stash lists: one that another overtook, or that began before the offer moved, changes nothing. */
  reads: number;
}

const offers = new WeakMap<FrameApi, Offer>();

function offerOf(api: FrameApi): Offer {
  let offer = offers.get(api);
  if (!offer) offers.set(api, offer = { stashes: [], title: '', tried: new Set(), busy: 0, reads: 0 });
  return offer;
}

const dismissedKey = (api: FrameApi): string => `restoreStash.dismissed:${api.host ?? ''}:${api.workspace}`;

function dismissed(api: FrameApi): string[] {
  try {
    const kept: unknown = JSON.parse(windowStore.get(dismissedKey(api)) ?? '[]');
    return Array.isArray(kept) ? kept.filter((sha): sha is string => typeof sha === 'string') : [];
  } catch {
    return [];
  }
}

/** Gives back what a Stash choice set aside, each repo's by the stash it made (never the top of the shared stack). */
export async function restoreStashes(api: FrameApi, stashes: readonly MadeStash[]): Promise<string[]> {
  const said: string[] = [];
  for (const { repo, sha } of stashes) {
    try {
      const answer = await callDaemon('git.stashPop', {}, { workspace: api.workspace, repo, stash: sha });
      if (answer.warning) said.push(answer.warning);
    } catch (error) {
      const message = messageOf(error);
      const stash = sha.slice(0, 12);
      // The daemon names the stash itself; a lost connection or an older daemon does not.
      // The workspace's own repository needs no name, so what was said starts the sentence.
      const line = repo === '.' ? message.charAt(0).toUpperCase() + message.slice(1) : `${repoName(repo)}: ${message}`;
      said.push(`${line}${message.includes(stash) ? '' : ` Your changes are kept in stash ${stash}.`}`);
    }
  }
  return said;
}

/** Runs `work` with no stash of it offered meanwhile. */
export async function withoutOffer<T>(api: FrameApi, work: () => Promise<T>): Promise<T> {
  const offer = offerOf(api);
  offer.busy += 1;
  try {
    return await work();
  } finally {
    offer.busy -= 1;
    offer.reads += 1;
  }
}

function show(api: FrameApi, stashes: MadeStash[], title: string): void {
  const offer = offerOf(api);
  offer.stashes = stashes;
  offer.title = title;
  offer.reads += 1;
  if (stashes.length === 0) {
    offer.close?.();
    offer.close = undefined;
    return;
  }
  const taken = (): void => show(api, [], '');
  offer.close = api.showBanner({
    id: BANNER,
    tone: title.startsWith(MERGED) ? 'info' : 'warning',
    title,
    ...(stashes.length > 1 ? { body: `Restore my changes gives back ${stashes.length === 2 ? 'both' : `all ${stashes.length}`} stashes, the oldest first.` } : {}),
    actions: [{
      label: 'Restore my changes',
      run: async () => {
        taken();
        for (const { sha } of stashes) offer.tried.add(sha);
        const problems = await withoutOffer(api, () => restoreStashes(api, stashes));
        if (problems.length === 0) { api.announce('Your changes are restored.'); return; }
        const close = api.showBanner({ id: BANNER, tone: 'warning', title: 'Some changes could not be restored as they were', body: problems.join('\n'), actions: [{ label: 'Dismiss', run: () => close() }] });
      },
    }, {
      // For good: the Git view still lists them.
      label: 'Dismiss',
      run: () => {
        windowStore.set(dismissedKey(api), JSON.stringify([...new Set([...dismissed(api), ...stashes.map(({ sha }) => sha)])]));
        taken();
      },
    }],
  });
}

const MERGED = 'The run merged.';

export function offerRestore(api: FrameApi, made: readonly MadeStash[], merged: boolean): void {
  show(api, [...offerOf(api).stashes, ...made], `${merged ? MERGED : 'The run did not merge.'} Your uncommitted changes are stashed.`);
}

/**
 * The stashes of a repository that Ordewell made in this folder, oldest first.
 * Every worktree of a repository shares its stashes: one made on a branch that
 * is checked out in another of the person's folders is that folder's.
 */
function ownStashes({ current, stashes, worktrees }: Branches): string[] {
  const elsewhere = new Set(worktrees.map(({ branch }) => branch).filter((branch) => branch !== null && branch !== current));
  return stashes.filter(({ message }) => {
    const branch = OWN_STASH.exec(message)?.[1];
    return branch !== undefined && !elsewhere.has(branch);
  }).map(({ sha }) => sha).reverse();
}

/** Offers what is stashed now, and takes back an offer of what is not any more. */
async function look(api: FrameApi): Promise<void> {
  const offer = offerOf(api);
  if (offer.busy > 0) return;
  const read = offer.reads += 1;
  const there: MadeStash[] = [];
  try {
    const repos = await readRepos(api.workspace);
    const lists = await Promise.all(repos.map(({ repo }) => readBranches(api.workspace, repo)));
    repos.forEach(({ repo }, i) => { for (const sha of ownStashes(lists[i]!)) there.push({ repo, sha }); });
  } catch {
    // Not read, so nothing is known of them: what is offered stays.
    return;
  }
  if (offer.busy > 0 || offer.reads !== read) return;
  const given = new Set([...dismissed(api), ...offer.tried]);
  const stashes = there.filter(({ sha }) => !given.has(sha));
  const same = stashes.length === offer.stashes.length && stashes.every(({ sha }) => offer.stashes.some((known) => known.sha === sha));
  if (!same) show(api, stashes, offer.title || 'Your uncommitted changes are still stashed, from before a run or its merge.');
}

/** Looks when the project opens, and while something is offered whenever it may have been restored or dropped elsewhere. */
export function watchStashes(api: FrameApi): Unregister {
  let connected = false;
  const again = (): void => { if (offerOf(api).stashes.length > 0) void look(api); };
  const seen = (state: string): void => {
    const was = connected;
    connected = state === 'connected';
    if (connected && !was) void look(api);
  };
  const offStatus = window.ordewell.daemon.onStatus((status) => seen(status.state));
  void window.ordewell.daemon.status().then((status) => { if (!connected) seen(status.state); });
  const offChange = onCheckoutChange(again);
  window.addEventListener('focus', again);
  return () => {
    offStatus();
    offChange();
    window.removeEventListener('focus', again);
  };
}
