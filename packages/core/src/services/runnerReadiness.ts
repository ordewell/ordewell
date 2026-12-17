import type { RunnerManifest } from '../plugins/types';
import { builtinManifestOf } from './RunnerAccounts';
import type { RunnerInstallation, RunnerUsability } from './RunnerInstallation';
import type { ModelResolver } from './ModelResolver';
import type { UnlistedReason } from './ModelDiscovery';
import { recordedRunnerEvidence } from './runnerAuth';
import type { SignInWaitPort } from './signInWait';
import { runnerChoice, runnerChoiceRefusal, runnerEntryReadiness, runnerReadiness, RunnerNotReadyError } from './runnerChoice';

export * from './runnerChoice';

export interface RunnerSignInCheck {
  installation: Pick<RunnerInstallation, 'refresh' | 'runnerUsability'>;
  /** The resolver for the same workspace, whose ACP handshake checks an agent with no status command. */
  resolver?: Pick<ModelResolver, 'rediscoverRunner'>;
  manifests?: { getManifest(runner: string): RunnerManifest | undefined };
}

const BUILTINS = { getManifest: builtinManifestOf };

/** The check a user's recheck runs, which forgets the record first. */
export type RunnerRecheck = RunnerSignInCheck & { installation: Pick<RunnerInstallation, 'refresh' | 'recheck' | 'runnerUsability'> };

/**
 * An agent with no status command whose only cheap sign-in check is opening an
 * ACP session, as discovery does: no poll can confirm its login, so a login
 * flow rechecks it once the user is done.
 */
export function checksSignInByHandshake(manifest: RunnerManifest | undefined): boolean {
  return !!manifest && !manifest.auth?.statusArgs && manifest.modelDiscovery.method === 'acp';
}

async function askAgain(runner: string, check: RunnerSignInCheck): Promise<RunnerUsability> {
  if (check.resolver && checksSignInByHandshake((check.manifests ?? BUILTINS).getManifest(runner))) {
    await check.resolver.rediscoverRunner(runner).catch(() => undefined);
  }
  return check.installation.runnerUsability(runner);
}

/**
 * Before a send to a planner recorded signed out: ask for current evidence,
 * keeping the blocker unless it arrives. A status command answers for
 * itself; a status-less ACP agent is asked by its own handshake, which a
 * refusal answers at once, so a sign-in done in another terminal is seen
 * without a recheck. An ask that gets no answer leaves the agent refused.
 */
export async function verifyRunnerSignIn(runner: string, check: RunnerSignInCheck): Promise<RunnerUsability> {
  check.installation.refresh();
  return askAgain(runner, check);
}

/**
 * The user's explicit recovery for one runner in one workspace: a login that
 * finished, or a recheck asked for. What was recorded is forgotten, then the
 * runner is asked as {@link verifyRunnerSignIn} asks it. Where nothing can
 * say, it reads `unknown`, never signed in on a terminal's exit alone, so the
 * user can send again and a new refusal records the blocker again. Nothing
 * is resent on the user's behalf.
 */
export async function recheckRunnerSignIn(runner: string, check: RunnerRecheck): Promise<RunnerUsability> {
  await check.installation.recheck(runner);
  return askAgain(runner, check);
}

/**
 * A sign-in wait's checks for a host that holds the installation itself (VS
 * Code): each look is the turn gate's {@link verifyRunnerSignIn}, offered only
 * for an agent whose status command can answer it, and the recheck after an
 * exit 0 is {@link recheckRunnerSignIn}, whose verdict keeps the ways in.
 */
export function runnerSignInChecks(runner: string, check: RunnerRecheck): Pick<SignInWaitPort, 'signedIn' | 'recheck'> {
  const polls = ((check.manifests ?? BUILTINS).getManifest(runner)?.auth?.statusArgs?.length ?? 0) > 0;
  return {
    ...(polls ? { signedIn: async () => (await verifyRunnerSignIn(runner, check)).auth?.state === 'signed-in' } : {}),
    recheck: async () => {
      const auth = (await recheckRunnerSignIn(runner, check)).auth;
      return { state: auth?.state ?? 'unknown', ...(auth?.signIn ? { signIn: auth.signIn } : {}) };
    },
  };
}

/** What {@link refuseBlockedPick} reads: the same check as a send, and that workspace's discovery answers. */
export interface RunnerPickCheck extends RunnerSignInCheck {
  workspace?: string;
  unlisted: () => Readonly<Record<string, UnlistedReason>>;
  /** A {@link runnerAuthClock} reading: a sign-out asked at or after it is the pick's own evidence, not asked again. */
  askedSince?: number;
  /**
   * Judge from the verdict this host holds, as a runner switched on is judged
   * (ADR-0086), rather than probe the runner afresh: only a sign-out recorded
   * before `askedSince` is asked again, for this runner alone. A slow agent's
   * probe would hold the switch as long as the agent takes. Whether the CLI
   * is still there is asked afresh, but only for {@link HELD_INSTALL_GRACE_MS}:
   * a runner removed since its last probe fails at once and is refused here,
   * while one whose `--version` is slow is there, and is judged from the held
   * verdict once the grace passes.
   */
  held?: boolean;
  /** {@link HELD_INSTALL_GRACE_MS}, for a host or test that wants another. */
  installGraceMs?: number;
  /**
   * A held pick admitted once the grace passed, judged afterwards: called with
   * the refusal the answer would have been, when that answer, arriving late,
   * says the runner cannot be picked (signed out, install failed). The pick
   * stays instant; the caller undoes it. Never called for a refusal that is
   * thrown, nor for an answer that is usable.
   */
  onLateRefusal?: (refusal: RunnerNotReadyError) => void;
}

/** How long a held switch-on waits for the install probe: a missing CLI answers in well under it, a slow agent does not. */
export const HELD_INSTALL_GRACE_MS = 1000;

/**
 * Refuse a new pick of `runner` — a planner switched to it, it switched on, a
 * task moved onto it — when its readiness blocks one (ADR-0052). The picker's
 * list may be stale, so it is judged again here as the send gate judges a
 * planner: a recorded sign-out is asked again first, so a sign-in done since
 * lets the pick through. A choice already made is never the caller's to pass.
 */
export async function refuseBlockedPick(runner: string, label: string, check: RunnerPickCheck): Promise<void> {
  const refusalOf = (usability: RunnerUsability): RunnerNotReadyError | undefined => {
    const readiness = runnerEntryReadiness({ id: runner, name: label, ...(usability.auth ? { auth: usability.auth } : {}), readiness: runnerReadiness(usability, check.unlisted()[runner]) });
    return runnerChoice(readiness).blocksNewChoice ? new RunnerNotReadyError(runner, readiness, runnerChoiceRefusal(label, readiness) ?? `${label} cannot be picked now.`) : undefined;
  };
  const usability = check.held ? await heldUsability(runner, check, refusalOf) : await freshUsability(runner, check);
  // A verdict with only a login command still names its way in, so the
  // refusal can offer that agent's Sign in. Unusable is a refusal too: a stale
  // picker must not save a planner that the one-runner probe found missing.
  const refusal = refusalOf(usability);
  if (refusal) throw refusal;
}

/**
 * A planner pick is a fresh check of this runner, not a fresh sweep of every
 * runner. Refreshing only this id also prevents a cached positive install or
 * auth result from admitting a runner the user has just removed or signed out.
 */
function freshUsability(runner: string, check: RunnerPickCheck): Promise<RunnerUsability> {
  check.installation.refresh(runner);
  return askAgain(runner, check);
}

/**
 * {@link RunnerPickCheck.held}: the login verdict held, with the install one
 * asked again, unless it is a sign-out recorded before the pick. One the pick itself just asked is as current as
 * another would be, and an agent whose check starts it on each of its models
 * (Copilot) takes long enough that two in a row outlast a client's wait (#13 F1).
 */
async function heldUsability(runner: string, check: RunnerPickCheck, refusalOf: (usability: RunnerUsability) => RunnerNotReadyError | undefined): Promise<RunnerUsability> {
  const evidence = recordedRunnerEvidence(runner, check.workspace);
  const current = check.askedSince !== undefined && evidence !== undefined && evidence.asOf >= check.askedSince;
  if (evidence?.auth.state === 'signed-out' && !current) return freshUsability(runner, check);
  // The login verdict is held, the install one is not: a cached positive would admit a runner removed since.
  check.installation.refresh(runner, { installOnly: true });
  // A CLI that is gone fails its spawn at once. One still answering after the
  // grace is started and only slow, so it is judged as held: its own probe
  // goes on and records its answer for the next look, and a negative one is
  // handed to onLateRefusal so the pick it admitted can be undone.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const slow = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), check.installGraceMs ?? HELD_INSTALL_GRACE_MS);
  });
  try {
    const asked = check.installation.runnerUsability(runner);
    asked.catch(() => undefined);
    const answer = await Promise.race([asked, slow]);
    if (answer !== undefined) return answer;
    void asked.then((late) => {
      const refusal = refusalOf(late);
      if (refusal) check.onLateRefusal?.(refusal);
    }, () => undefined);
    return { usable: true, ...(evidence ? { auth: evidence.auth } : {}) };
  } finally {
    clearTimeout(timer);
  }
}
