import { uiText } from '@ordewell/core/plan-utils';
import type { AiProvider, Escalation } from '@ordewell/core';
import {
  describeSignInWays, onPerson, RUNNER_INSTALL_DOCS, setsUpKey, signInAction, signInOfVerdict, type SignInSyntax,
} from '@ordewell/core/plan-utils';
import type { StatusId } from '@ordewell/ui/design';
import type { DaemonCallResult, RecentGit } from '../../shared/bridge';
import type { RunnerLine } from '../runners';

/**
 * What the welcome window (design W1) draws, worked out from the daemon's
 * answers and the app's store without touching the DOM, so each state is
 * testable on its own.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const UNITS: Array<[Intl.RelativeTimeFormatUnit, number]> = [
  ['year', 365 * 24 * 3600],
  ['month', 30 * 24 * 3600],
  ['week', 7 * 24 * 3600],
  ['day', 24 * 3600],
  ['hour', 3600],
  ['minute', 60],
];

const RELATIVE = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });

/** "4 minutes ago", "yesterday"; empty for a time that does not parse. */
export function relativeTime(iso: string, now: Date): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return '';
  const seconds = Math.round((now.getTime() - at) / 1000);
  if (seconds < 60) return uiText('just now');
  for (const [unit, size] of UNITS) {
    if (seconds >= size) return RELATIVE.format(-Math.floor(seconds / size), unit);
  }
  return uiText('just now');
}

/** The relative time's tooltip: the date in full. */
export function fullDate(iso: string): string {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? '' : at.toLocaleString(undefined, { dateStyle: 'full', timeStyle: 'short' });
}

/**
 * A path cut in its middle, so both the root and the folder's own name stay
 * (checklist O2). The card's narrowest width holds about this many monospace
 * characters; CSS still ends-ellipsis anything wider.
 */
export const PATH_CHARS = 34;

export function middleEllipsis(text: string, max = PATH_CHARS): string {
  if (text.length <= max) return text;
  const keep = max - 1;
  const head = Math.ceil(keep / 2);
  return `${text.slice(0, head)}…${text.slice(text.length - (keep - head))}`;
}

/** GET /api/git/repos as the one line a card shows; undefined when the answer is not that shape. */
export function gitFromRepos(data: unknown): RecentGit | undefined {
  if (!isRecord(data) || !Array.isArray(data.repos)) return undefined;
  const repos = data.repos.filter(isRecord);
  if (repos.length === 0) return { kind: 'none' };
  // A single repository is the folder itself; anything else is a group (ADR-0014).
  if (repos.length === 1 && repos[0].repo === '.') {
    const branch = repos[0].branch;
    return typeof branch === 'string' && branch !== '' ? { kind: 'branch', name: branch } : { kind: 'detached' };
  }
  return { kind: 'repos', count: repos.length };
}

export function gitLine(git: RecentGit): string {
  switch (git.kind) {
    case 'branch': return git.name;
    case 'detached': return uiText('Detached HEAD');
    case 'repos': return git.count === 1 ? '1 repository' : `${git.count} repositories`;
    case 'none': return uiText('Not a git repository');
  }
}

export interface SessionLook {
  status: StatusId;
  word: string;
}

/** A plan's status (SessionMeta) as a status shape and the word the Sessions list uses. */
export function sessionLook(status: string): SessionLook {
  switch (status) {
    case 'running': return { status: 'running', word: uiText('Running') };
    case 'completed': return { status: 'passed', word: uiText('Settled') };
    case 'approved': return { status: 'not-started', word: uiText('Started') };
    case 'rejected': return { status: 'blocked', word: uiText('Rejected') };
    case 'draft': return { status: 'not-started', word: uiText('Draft') };
    default: return { status: 'not-started', word: status === '' || status === 'unknown' ? uiText('Unknown') : status };
  }
}

/**
 * The Needs you count across the sessions asked about. A session nobody holds
 * answers 404 (it is not live, so nothing waits on the user) and adds nothing;
 * any other failure makes the count unknown rather than a guessed zero.
 */
export function needsYouCount(results: DaemonCallResult[]): number | undefined {
  let count = 0;
  for (const result of results) {
    if (!result.ok) {
      if (result.status === 404) continue;
      return undefined;
    }
    if (!isRecord(result.data) || !Array.isArray(result.data.escalations)) return undefined;
    count += onPerson(result.data.escalations as Pick<Escalation, 'withPlanner'>[]).length;
  }
  return count;
}

/** How long the runner row waits before it says the daemon did not answer, rather than "Checking…" for ever. */
export const RUNNERS_TIMEOUT_MS = 15_000;

/** A call that has not answered in `ms` settles as a failure with no status. */
export function withTimeout(call: Promise<DaemonCallResult>, ms: number, what: string): Promise<DaemonCallResult> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ ok: false, error: uiText('{what} did not answer within {round} seconds.', { what, round: Math.round(ms / 1000) }) }), ms);
    call.then(
      (result) => { clearTimeout(timer); resolve(result); },
      (error: unknown) => { clearTimeout(timer); resolve({ ok: false, error: error instanceof Error ? error.message : String(error) }); },
    );
  });
}

/** The daemon's own words for a failed call, as the shared error banner gives them. */
export function failureMessage(result: DaemonCallResult & { ok: false }): string {
  if (isRecord(result.data) && typeof result.data.error === 'string' && result.data.error !== '') return result.data.error;
  return result.error;
}

export type RunnerTone = 'passed' | 'attention' | 'idle' | 'failed';

export interface RunnerCardModel {
  id: string;
  tone: RunnerTone;
  word: string;
  version?: string;
  hint?: string;
  /** A command to show in the mono face, under the hint. */
  command?: string;
  /** The runner's own install page, for a missing one. */
  docs?: string;
  /**
   * The button a signed-out agent gets: its login, the key entry, or, for an
   * agent that only lacks a key Ordewell cannot hand it, the same login as its setup.
   */
  action?: 'login' | 'key' | 'set-up';
  /** The vendor a key entry is for. */
  provider?: AiProvider;
  /** The agent's name, for the key entry's wording. */
  runnerLabel?: string;
}

/** Each runner's own install page, from core's manifest, opened through main's https-only `shell.openExternal`. */
export const INSTALL_DOCS: Readonly<Record<string, string>> = RUNNER_INSTALL_DOCS;

/**
 * The welcome window has no composer, so its ways in are the card's own
 * buttons, not the terminal UI's /login and /key-set (ADR-0052).
 */
const WELCOME_SIGN_IN: SignInSyntax = {
  login: () => uiText('the Log in button'),
  chooseKey: (_provider, label) => `the Set API key… button and choose ${label}`,
  keyVerb: 'use',
};

/**
 * The card's and the login dialog's words for the ways in. An agent that only
 * lacks a key (`setUp`, its name) has its login as its Set up button (ADR-0060).
 */
export function welcomeSignIn(setUp?: string): SignInSyntax {
  return setUp === undefined ? WELCOME_SIGN_IN : { ...WELCOME_SIGN_IN, login: () => uiText('the Set up {setUp} button', { setUp }) };
}

export function runnerCard(line: RunnerLine, name: string): RunnerCardModel {
  const version = line.version ? { version: line.version } : {};
  // An agent Ordewell cannot start is no better for being signed in, and a login
  // or key would not help it, so its reason is the whole card.
  if (line.unavailable && line.state !== 'off' && line.state !== 'missing') {
    return { id: line.id, tone: 'failed', word: uiText('Unavailable'), ...version, hint: line.unavailable };
  }
  switch (line.state) {
    case 'signed-in':
      // A provider runner's sign-in is its key, the reason it is listed at all
      // (ADR-0070), so the card says which runner it is rather than a login.
      if (line.provider) return { id: line.id, tone: 'passed', word: uiText('Key set'), hint: uiText('The built-in runner, on your {name} key.', { name }) };
      return { id: line.id, tone: 'passed', word: uiText('Signed in'), ...version };
    case 'signed-out': {
      // The agent's own ways in, worded once by core (ADR-0052): a key-based
      // agent names the key entry, never a CLI sign-in it does not have.
      const signIn = line.signIn ?? signInOfVerdict(line.id, name, line.loginCommand ? { loginCommand: line.loginCommand } : undefined);
      // Never asked, so never signed out: it lacks a key, as the chat's picker says (runnerChoice).
      const setsUp = setsUpKey(signIn);
      const hint = signIn ? describeSignInWays(signIn, welcomeSignIn(setsUp ? name : undefined)) : '';
      const action = setsUp ? 'set-up' : signInAction(signIn);
      return {
        id: line.id,
        tone: 'attention',
        word: setsUp ? uiText('API key needed') : uiText('Signed out'),
        ...version,
        ...(hint ? { hint } : {}),
        ...(line.loginCommand ? { command: line.loginCommand.join(' ') } : {}),
        ...(action ? { action } : {}),
        ...(action === 'key' && signIn?.key ? { provider: signIn.key.provider, runnerLabel: name } : {}),
        ...(action === 'login' || action === 'set-up' ? { runnerLabel: name } : {}),
      };
    }
    case 'unknown':
      return { id: line.id, tone: 'idle', word: uiText('Not checked'), ...version, ...(line.detail ? { hint: line.detail } : {}) };
    case 'off':
      return { id: line.id, tone: 'idle', word: uiText('Off in Settings'), ...version };
    // Not having an agent is no fault, so it is not drawn as one (F9).
    case 'missing':
      return {
        id: line.id,
        tone: 'idle',
        word: uiText('Not installed'),
        hint: uiText('Install {name}, then Retry.', { name }),
        ...(Object.hasOwn(INSTALL_DOCS, line.id) ? { docs: INSTALL_DOCS[line.id] } : {}),
      };
  }
}

/** Ready to work, then installed but held back (signed out, unchecked, off, too old). */
function rank(line: RunnerLine): number {
  if (line.state === 'signed-in' && !line.unavailable) return 0;
  if ((line.state === 'signed-out' || line.state === 'unknown') && !line.unavailable) return 1;
  return 2;
}

/**
 * The cards in the order a first look wants them: the agents that can work
 * first, then the installed ones with something to fix, and the ones this
 * machine does not have set aside under *More agents*. Each group keeps core's
 * order. With none installed, `shown` is empty and `more` holds them all.
 */
export function runnerGroups(lines: RunnerLine[]): { shown: RunnerLine[]; more: RunnerLine[] } {
  const installed = lines.filter((line) => line.state !== 'missing');
  // Array.prototype.sort is stable, so core's order holds within each rank.
  return { shown: [...installed].sort((a, b) => rank(a) - rank(b)), more: lines.filter((line) => line.state === 'missing') };
}

/** Whether one agent can work as things stand; an unread sign-in counts, since only a turn can tell. */
export function agentReady(lines: RunnerLine[]): boolean {
  return lines.some((line) => (line.state === 'signed-in' || line.state === 'unknown') && !line.unavailable);
}

/** The runner row is empty only when every runner is turned off: a missing one still has its install hint to show. */
export function noRunnerOn(lines: RunnerLine[]): boolean {
  return lines.length > 0 && lines.every((line) => line.state === 'off');
}

/** The recent cards shown before *Show all*. */
export const MAX_CARDS = 9;

/** The shortcut's modifier as the platform writes it. */
export function modKey(platform: string | undefined): string {
  return platform === 'darwin' ? '⌘' : 'Ctrl+';
}
