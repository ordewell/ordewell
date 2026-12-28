import type { AiProvider } from '../interfaces/IConfig';
import type { RunnerId } from '../models/Task';
import { VENDORS } from './apiProviders';

/**
 * The built-in runners as a surface reads them: the id core keys everything by,
 * the name people see, and the vendor's own installation page.
 *
 * Browser-safe on purpose. The manifests that declare a runner also carry its
 * Node-only readers, and its connector drives processes, so a renderer cannot
 * import either; this table is the one place a renderer reads, and
 * `installDocs.test.ts` fails if a built-in manifest or connector disagrees
 * with it. Code that runs on Node asks the connector.
 */
export interface RunnerCatalogEntry {
  id: RunnerId;
  label: string;
  /** The label in a narrow row: shortened, never dropped. The label itself when absent. */
  shortLabel?: string;
  /**
   * Its connector does not plan: it runs tasks and is listed, but is never
   * offered as a planner (ADR-0060, R3).
   */
  taskOnly?: true;
  /**
   * The vendors whose key Ordewell must hold, one of them, before this agent
   * can plan: a planner whose restricted start leaves its own sign-in behind,
   * so every surface says so instead of "no API key needed" (ADR-0060). It
   * repeats what the agent's key route says, which a renderer cannot load.
   */
  plansOnKey?: readonly AiProvider[];
  /** False for an agent whose recorded sessions state no tokens, or only how large its context is or what a turn's last call took; see {@link reportsTokens}. */
  reportsTokens?: false;
  installDocs: string;
  /**
   * The vendor's documented one-line installers, each spelled so any shell of
   * its platform runs it (Command Prompt has no `irm`), for an agent a first screen
   * with nothing that can plan offers to install; the rest stay one /planner
   * away once installed.
   */
  installers?: Readonly<Record<'posix' | 'windows', string>>;
}

/**
 * Cursor and Grok Build have no vendor page for the CLIs Ordewell was tested
 * with: those now present the vendor's new unified CLI. Their installers are
 * raw shell scripts, so the link is the Ordewell section that gives each
 * command and says which CLI it installs.
 */
const RUNNERS_DOC = 'https://github.com/ordewell/ordewell/blob/main/docs/planners-and-runners.md';

/** Every vendor with an OpenAI-compatible endpoint: all but Anthropic, which speaks its own protocol. */
const OPENAI_COMPATIBLE = (Object.keys(VENDORS) as AiProvider[]).filter((vendor) => vendor !== 'anthropic');

/** In manifest order, which is picker order on every surface. */
export const RUNNER_CATALOG: readonly RunnerCatalogEntry[] = [
  // The two agents most people already pay for, so the ones a first screen offers to install.
  {
    id: 'claude-code', label: 'Claude Code', shortLabel: 'Claude', installDocs: 'https://code.claude.com/docs/en/setup',
    installers: { posix: 'curl -fsSL https://claude.ai/install.sh | bash', windows: 'powershell -ExecutionPolicy ByPass -c "irm https://claude.ai/install.ps1 | iex"' },
  },
  {
    id: 'codex', label: 'Codex', installDocs: 'https://github.com/openai/codex',
    installers: {
      posix: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh',
      windows: 'powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"',
    },
  },
  { id: 'opencode', label: 'OpenCode', installDocs: 'https://opencode.ai/docs' },
  { id: 'pi', label: 'Pi', installDocs: 'https://pi.dev/docs/latest' },
  { id: 'copilot-cli', label: 'GitHub Copilot CLI', installDocs: 'https://docs.github.com/en/copilot/how-tos/set-up/install-copilot-cli' },
  { id: 'qwen-code', label: 'Qwen Code', reportsTokens: false, installDocs: 'https://github.com/QwenLM/qwen-code' },
  { id: 'cline', label: 'Cline', reportsTokens: false, installDocs: 'https://docs.cline.bot/getting-started/installing-cline' },
  { id: 'gemini-cli', label: 'Gemini CLI', installDocs: 'https://github.com/google-gemini/gemini-cli' },
  { id: 'cursor-agent', label: 'Cursor', reportsTokens: false, installDocs: `${RUNNERS_DOC}#supported-agents` },
  { id: 'goose', label: 'goose', reportsTokens: false, installDocs: 'https://goose-docs.ai/docs/getting-started/installation' },
  { id: 'antigravity-cli', label: 'Antigravity CLI', installDocs: 'https://antigravity.google/docs/cli' },
  { id: 'deepseek-harness', label: 'DeepSeek Harness', plansOnKey: ['deepseek', 'openrouter'], reportsTokens: false, installDocs: 'https://github.com/deepseek-ai/deepseek-harness' },
  { id: 'grok-build', label: 'Grok Build', plansOnKey: ['openrouter'], installDocs: `${RUNNERS_DOC}#grok-build` },
  { id: 'kimi-code', label: 'Kimi Code', plansOnKey: OPENAI_COMPATIBLE, reportsTokens: false, installDocs: 'https://moonshotai.github.io/kimi-code/en/' },
];

export const RUNNER_IDS: readonly RunnerId[] = RUNNER_CATALOG.map((runner) => runner.id);

export const RUNNER_LABELS: Readonly<Record<string, string>> = Object.fromEntries(
  RUNNER_CATALOG.map((runner) => [runner.id, runner.label]),
);

export const RUNNER_INSTALL_DOCS: Readonly<Record<string, string>> = Object.fromEntries(
  RUNNER_CATALOG.map((runner) => [runner.id, runner.installDocs]),
);

/**
 * Whether a runner, or an account of it, says what its turns used. One that
 * does not (or states only its context, or its last call) is charged an estimate as it goes
 * (`UsageEstimator`); one listed wrongly is only found out a turn later.
 */
export function reportsTokens(runner: string): boolean {
  const base = runner.includes(':') ? runner.slice(0, runner.indexOf(':')) : runner;
  return RUNNER_CATALOG.find((entry) => entry.id === base)?.reportsTokens !== false;
}

/** The vendors a runner, or an account of it, plans on the key of; undefined for one that plans with no API key. */
export function plannerKeysOf(runner: string): readonly AiProvider[] | undefined {
  const base = runner.includes(':') ? runner.slice(0, runner.indexOf(':')) : runner;
  return RUNNER_CATALOG.find((entry) => entry.id === base)?.plansOnKey;
}
