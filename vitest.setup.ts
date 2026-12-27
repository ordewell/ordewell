import { mkdtempSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, vi } from 'vitest';
import { clearHostOrdewell, homeEnv, patient, removeDir, setEnv } from './packages/core/src/testEnv';
import { PROVIDER_PRIORITY, VENDORS } from './packages/core/src/services/apiProviders';

// First, so what is set below stands.
clearHostOrdewell();

// No test reaches ordewell.ai (ADR-0048). A test of the version check passes
// its own env, so this only silences the CLI, daemon and extension code that
// starts one as a side effect, and every child process they spawn.
process.env.ORDEWELL_NO_VERSION_CHECK = '1';
// Nor models.dev: model details come from the bundled snapshot. A test of the
// refresh builds its own store with its own env.
process.env.ORDEWELL_NO_MODELS_DEV = '1';
// Tests assert the English copy, so a developer's LANG=ru_RU must not translate
// it, nor reach the CLI and daemon children they spawn. A test of a language sets its own.
process.env.ORDEWELL_LANG = 'en';

// A host agent session (an Ordewell planner, say) exports the planner it chose.
// CI has none, and a test must not plan with the host's agent: the settings
// route would spawn that CLI's model discovery and hang on a fresh HOME.
delete process.env.AI_PROVIDER;
delete process.env.ORCHESTRATOR_MODEL;
// Nor a provider key or endpoint the developer exported: one alone lists,
// enables and starts that provider's runner (ADR-0070), so a keyed shell failed
// tests CI passed. A test that needs one sets it with setEnv. A live run
// (ORDEWELL_LIVE_AGENTS) keeps them, since it spends the host's own on purpose.
if (!process.env.ORDEWELL_LIVE_AGENTS) {
  for (const provider of PROVIDER_PRIORITY) {
    const { apiKeyEnvVar, detectEnvVars, baseUrlEnvVar } = VENDORS[provider];
    for (const name of [apiKeyEnvVar, ...detectEnvVars, ...(baseUrlEnvVar ? [baseUrlEnvVar] : [])]) delete process.env[name];
  }
}

// Every test file runs under a home of its own, on every platform. One that
// started a daemon or the CLI without setting a home wrote the user's real
// ~/.ordewell, and on Windows so did every one that set HOME alone, which no
// home there is read from. A test that needs a home of its own sets one over
// this one with homeEnv. The engine's contexts stay where the user keeps them,
// for the container suites.
process.env.DOCKER_CONFIG ??= join(homedir(), '.docker');
const home = mkdtempSync(join(tmpdir(), 'ordewell-test-home-'));
setEnv({ ...homeEnv(home), XDG_CONFIG_HOME: undefined, XDG_DATA_HOME: undefined });
// What a child still holds there at the end leaves a scratch folder, not a failed file.
afterAll(() => removeDir(home).catch(() => undefined));

// Git as it comes, whatever this host configured: Git for Windows turns
// core.autocrlf on system-wide, so a test reading back what a checkout wrote
// read CRLF on Windows alone. The global config is the home's, above.
process.env.GIT_CONFIG_NOSYSTEM = '1';

// vi.waitFor gives up after one second, and vitest has no setting for that.
// Much here waits on real I/O (git, file-system events, child processes), which
// a loaded machine slows past a second: the full suite, under coverage, on a CI
// runner. A wait that succeeds returns as soon as it does, so a longer default
// costs time only in a test that is failing anyway. A timeout a call passes
// itself still wins, and every one, the default too, is as much longer on
// Windows as a test's own limit is (`patient`).
const WAIT_FOR_TIMEOUT_MS = 10_000;

const waitFor = vi.waitFor;
vi.waitFor = ((callback, options) => {
  const { timeout = WAIT_FOR_TIMEOUT_MS, ...rest } = typeof options === 'number' ? { timeout: options } : options ?? {};
  return waitFor(callback, { ...rest, timeout: patient(timeout) });
}) as typeof vi.waitFor;
