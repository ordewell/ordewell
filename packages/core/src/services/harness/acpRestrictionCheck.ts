import type { AgentProcessDeps } from './AgentAdapter';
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
  const proc = new RunnerProcess(deps);
  let out = '';
  try {
    await proc.start(run.cwd, () => ({ command: run.command, args: [...run.args], env: () => run.env, envWithout: isProviderKey, cwd: run.startIn }), async () => {
      proc.readStdout((text) => { out += text; });
    });
  } catch (error) {
    return `it could not be run: ${error instanceof Error ? error.message : String(error)}`;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const gaveUp = new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), run.timeoutMs ?? RESTRICTION_CHECK_TIMEOUT_MS); });
  const how = await Promise.race([proc.ended.then(() => 'ended' as const), gaveUp]);
  clearTimeout(timer);
  proc.dispose();
  if (how === 'timeout') return 'it did not finish in time';
  if (proc.exitCode === 0) return null;
  return proc.withStderrTail(`it ${proc.describeExit()}${out.trim() ? `:\n${proc.redact(out.trim())}` : ''}`);
}
