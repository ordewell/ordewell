import { baseRunnerOf } from '../runnerAccountIds';
import { RUNNER_LABELS } from '../runnerCatalog';
import { compareVersions } from '../../utils/version';
import { connectorFor } from './connectors';

/**
 * Whether a harness planner may be offered its own shell (ADR-0036 N2, N4), and
 * why not when it cannot. Each connector's {@link NativeShellSupport} is the
 * live checks and nothing more: a harness or version none names has not been
 * checked, so it keeps `run_command` alone. A new harness release is not handed
 * an older release's checks; it waits for its own.
 */
export type NativeShellOffer =
  | { offered: true }
  /** A whole sentence, shown once per session and in the setting's description. */
  | { offered: false; reason: string };

/** What the live checks say of one runner's own shell under Ordewell's sandbox (ADR-0036, Live checks). */
export type NativeShellSupport =
  /** Its planner is settled without the opt-in, which changes nothing for it: `why`, as a whole sentence. */
  | { kind: 'settled'; why(platform: NodeJS.Platform): string }
  | {
    kind: 'checked';
    /** The version the checks ran on; earlier versions were not checked. */
    since: string;
    /** The first version after the checked line; nothing at or above it was checked. */
    before: string;
    /** Where the checks ran. A platform not named here was not checked. */
    platforms: readonly NodeJS.Platform[];
    /** The versions that report none, where the harness has such, as the refusal names them. */
    unreported?: string;
  }
  | { kind: 'unchecked' };

const PLATFORM_LABELS: Partial<Record<NodeJS.Platform, string>> = {
  darwin: 'macOS',
  linux: 'Linux',
  win32: 'Windows',
};

/**
 * What to tell the user about the opt-in for this harness. `version` is the
 * one the harness reported: Claude Code's `init` line, or an OpenCode 2.x
 * server's `/api/info`. Null means it reported none — Claude Code before its
 * first `init`, or OpenCode 1.x, which does not answer with one.
 *
 * Linux is deliberately not offered yet: N2 asks for checks on the installed
 * version, the checks were run on macOS, and bubblewrap passing is a sandbox
 * probe rather than a live check of either harness's shell.
 */
export function nativeShellOffer(input: {
  runner: string;
  version: string | null;
  platform?: NodeJS.Platform;
}): NativeShellOffer {
  const platform = input.platform ?? process.platform;
  // An account's runner is its agent's binary (ADR-0082): what was checked of one holds for the other.
  const label = RUNNER_LABELS[baseRunnerOf(input.runner)] ?? input.runner;
  const checked = connectorFor(input.runner)?.nativeShell;
  if (checked?.kind === 'settled') return { offered: false, reason: checked.why(platform) };
  if (checked?.kind !== 'checked') {
    return { offered: false, reason: `${label} has not been checked live, so its own shell is not offered.` };
  }
  if (!checked.platforms.includes(platform)) {
    const checkedOn = checked.platforms.map((one) => PLATFORM_LABELS[one] ?? one).join(', ');
    return {
      offered: false,
      reason: `The opt-in was checked on ${checkedOn} only, and not on ${PLATFORM_LABELS[platform] ?? platform}.`,
    };
  }
  if (input.version === null) {
    if (checked.unreported) {
      return {
        offered: false,
        reason: `${checked.unreported} does not report a version and was not checked; the opt-in was checked on ${label} ${checked.since}.`,
      };
    }
    return { offered: false, reason: `${label} has not reported its version, so it has not been checked.` };
  }
  if (compareVersions(input.version, checked.since) < 0 || compareVersions(input.version, checked.before) >= 0) {
    return {
      offered: false,
      reason: `${label} ${input.version} has not been checked; the opt-in was checked on ${label} ${checked.since}.`,
    };
  }
  return { offered: true };
}
