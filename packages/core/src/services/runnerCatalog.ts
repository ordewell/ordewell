import type { AiProvider } from '../interfaces/IConfig';
import type { RunnerId } from '../models/Task';
import { VENDORS } from './apiProviders';

/**
 * The built-in runners as a surface reads them: the id core keys everything by,
 * the name people see, and the vendor's own installation page.
 *
 * Browser-safe on purpose. The manifests that declare a runner also carry its
 * Node-only readers, so a renderer cannot import them; this table is the one
 * place a renderer reads, and `installDocs.test.ts` fails if a built-in
 * manifest disagrees with it.
 */
export interface RunnerCatalogEntry {
  id: RunnerId;
  label: string;
  /**
   * Whether it is a harness planner: its connector plans. A task-only runner
   * runs tasks and is listed, but never offered as a planner (ADR-0060, R3).
   */
  plans: boolean;
  /**
   * The vendors whose key Ordewell must hold, one of them, before this agent
   * can plan: a planner whose restricted start leaves its own sign-in behind,
   * so every surface says so instead of "no API key needed" (ADR-0060). It
   * repeats what the agent's key route says, which a renderer cannot load.
   */
  plansOnKey?: readonly AiProvider[];
  installDocs: string;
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
  { id: 'claude-code', label: 'Claude Code', plans: true, installDocs: 'https://code.claude.com/docs/en/setup' },
  { id: 'codex', label: 'Codex', plans: true, installDocs: 'https://github.com/openai/codex' },
  { id: 'opencode', label: 'OpenCode', plans: true, installDocs: 'https://opencode.ai/docs' },
  { id: 'pi', label: 'Pi', plans: true, installDocs: 'https://pi.dev/docs/latest' },
  { id: 'copilot-cli', label: 'GitHub Copilot CLI', plans: true, installDocs: 'https://docs.github.com/en/copilot/how-tos/set-up/install-copilot-cli' },
  { id: 'qwen-code', label: 'Qwen Code', plans: true, installDocs: 'https://github.com/QwenLM/qwen-code' },
  { id: 'cline', label: 'Cline', plans: true, installDocs: 'https://docs.cline.bot/getting-started/installing-cline' },
  { id: 'gemini-cli', label: 'Gemini CLI', plans: true, installDocs: 'https://github.com/google-gemini/gemini-cli' },
  { id: 'cursor-agent', label: 'Cursor', plans: true, installDocs: `${RUNNERS_DOC}#supported-agents` },
  { id: 'goose', label: 'goose', plans: true, installDocs: 'https://goose-docs.ai/docs/getting-started/installation' },
  { id: 'antigravity-cli', label: 'Antigravity CLI', plans: true, installDocs: 'https://antigravity.google/docs/cli' },
  { id: 'deepseek-harness', label: 'DeepSeek Harness', plans: true, plansOnKey: ['deepseek', 'openrouter'], installDocs: 'https://github.com/deepseek-ai/deepseek-harness' },
  { id: 'grok-build', label: 'Grok Build', plans: true, plansOnKey: ['openrouter'], installDocs: `${RUNNERS_DOC}#grok-build` },
  { id: 'kimi-code', label: 'Kimi Code', plans: true, plansOnKey: OPENAI_COMPATIBLE, installDocs: 'https://moonshotai.github.io/kimi-code/en/' },
];

export const RUNNER_IDS: readonly RunnerId[] = RUNNER_CATALOG.map((runner) => runner.id);

export const RUNNER_LABELS: Readonly<Record<string, string>> = Object.fromEntries(
  RUNNER_CATALOG.map((runner) => [runner.id, runner.label]),
);

export const RUNNER_INSTALL_DOCS: Readonly<Record<string, string>> = Object.fromEntries(
  RUNNER_CATALOG.map((runner) => [runner.id, runner.installDocs]),
);

/** The vendors a runner, or an account of it, plans on the key of; undefined for one that plans with no API key. */
export function plannerKeysOf(runner: string): readonly AiProvider[] | undefined {
  const base = runner.includes(':') ? runner.slice(0, runner.indexOf(':')) : runner;
  return RUNNER_CATALOG.find((entry) => entry.id === base)?.plansOnKey;
}
