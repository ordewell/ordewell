import { accessSync, constants, realpathSync, statSync } from 'fs';
import { posix } from 'path';
import { augmentedPath } from '../../utils/shellPath';
import type { AgentProcessDeps } from './AgentAdapter';
import type { AcpUntestedBuild } from './acpProfiles';
import { RunnerProcess } from './runnerProcess';
import { PROVIDER_KEY_VARIABLES } from '../apiProviders';

// Windows variable names are case-insensitive.
const PROVIDER_KEYS = new Set(PROVIDER_KEY_VARIABLES.map((name) => name.toUpperCase()));
const isProviderKey = (name: string) => PROVIDER_KEYS.has(name.toUpperCase());

/** How long a restriction's check may take before the start is refused as unchecked. */
export const RESTRICTION_CHECK_TIMEOUT_MS = 20_000;

export interface RestrictionCheckRun {
  /** The workspace the start is for, whose variables the check runs under as the agent would. */
  cwd: string;
  /** Where the check runs: the directory the agent will start in. */
  startIn: string;
  command: string;
  args: readonly string[];
  /** The restricted start's own variables: its homes and its temp directory, never a key, which no layer hands the check. */
  env: Record<string, string>;
  timeoutMs?: number;
}

/**
 * Runs a restricted start's check of its own files (`AcpRestriction.check`)
 * and says why it failed, or null when it exited 0. A check that cannot be
 * run, is killed or outlasts its time has failed: the restriction is unproven,
 * so the start is refused, never run on a config the agent may not have read.
 */
export async function failedRestrictionCheck(deps: AgentProcessDeps, run: RestrictionCheckRun): Promise<string | null> {
  return (await runWithoutKeys(deps, run)).failed;
}

/**
 * Whether the command a restricted start would run is `build`: by the name of
 * the file it leads to, then by its `--version`. `tested` only where it names
 * itself as the recorded build; a command that fails, hangs or says anything
 * else is `unclear`, which refuses the start too.
 */
export async function identifyBuild(deps: AgentProcessDeps, build: AcpUntestedBuild, run: Omit<RestrictionCheckRun, 'args'>): Promise<'tested' | 'untested' | 'unclear'> {
  if ((deps.platform ?? process.platform) !== 'win32') {
    const file = fileRun(run.command, await (deps.resolvePath ?? augmentedPath)(), run.startIn);
    if (file !== null && build.file(posix.basename(file))) return 'untested';
  }
  const { failed, stdout } = await runWithoutKeys(deps, { ...run, args: ['--version'] });
  const lines = stdout.split('\n').map((line) => line.trim());
  if (lines.some((line) => build.versionLine(line))) return 'untested';
  return failed === null && lines.some((line) => build.testedLine(line)) ? 'tested' : 'unclear';
}

/** The file a POSIX spawn of `command` runs, links followed: the first executable of that name on `PATH`. */
function fileRun(command: string, PATH: string, from: string): string | null {
  for (const dir of PATH.split(posix.delimiter).filter(Boolean)) {
    const candidate = posix.resolve(from, dir, command);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return realpathSync(candidate);
    } catch {
      continue;
    }
  }
  return null;
}

/** Runs one of a restricted start's own checks to its end, holding no provider key. */
async function runWithoutKeys(deps: AgentProcessDeps, run: RestrictionCheckRun): Promise<{ failed: string | null; stdout: string }> {
  const proc = new RunnerProcess(deps);
  let out = '';
  try {
    await proc.start(run.cwd, () => ({ command: run.command, args: [...run.args], env: () => run.env, envWithout: isProviderKey, cwd: run.startIn }), async () => {
      proc.readStdout((text) => { out += text; });
    });
  } catch (error) {
    return { failed: `it could not be run: ${error instanceof Error ? error.message : String(error)}`, stdout: out };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const gaveUp = new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), run.timeoutMs ?? RESTRICTION_CHECK_TIMEOUT_MS); });
  const how = await Promise.race([proc.ended.then(() => 'ended' as const), gaveUp]);
  clearTimeout(timer);
  proc.dispose();
  if (how === 'timeout') return { failed: 'it did not finish in time', stdout: out };
  if (proc.exitCode === 0) return { failed: null, stdout: out };
  return { failed: proc.withStderrTail(`it ${proc.describeExit()}${out.trim() ? `:\n${proc.redact(out.trim())}` : ''}`), stdout: out };
}
