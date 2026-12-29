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
   * What it needs to run, in a few words, as its vendor says it: "free" only
   * where the vendor does, and never an amount, since both change.
   */
  account: string;
  /** What to know before choosing it, in one short sentence, for the rare agent with something to say. */
  note?: string;
  /**
   * The vendor's documented one-line installers, each spelled so any shell of
   * its platform runs it (Command Prompt has no `irm`). Absent where the
   * vendor gives no single command, or gives one for a CLI Ordewell has not
   * been tested with.
   */
  installers?: Readonly<Partial<Record<'posix' | 'windows', string>>>;
}

/**
 * Cursor and Grok Build have no vendor page for the CLIs Ordewell was tested
 * with: those now present the vendor's new unified CLI. Their installers are
 * raw shell scripts, so the link is the Ordewell section that gives each
 * command and says which CLI it installs. DeepSeek Harness's own page only
 * starts its web page and never puts `dsh` on PATH, so it links there too.
 */
const RUNNERS_DOC = 'https://github.com/ordewell/ordewell/blob/main/docs/planners-and-runners.md';

/** Every vendor with an OpenAI-compatible endpoint: all but Anthropic, which speaks its own protocol. */
const OPENAI_COMPATIBLE = (Object.keys(VENDORS) as AiProvider[]).filter((vendor) => vendor !== 'anthropic');

/** In manifest order, which is picker order on every surface. */
export const RUNNER_CATALOG: readonly RunnerCatalogEntry[] = [
  {
    id: 'claude-code', label: 'Claude Code', shortLabel: 'Claude', account: 'Paid Claude plan or API key',
    installDocs: 'https://code.claude.com/docs/en/setup',
    installers: { posix: 'curl -fsSL https://claude.ai/install.sh | bash', windows: 'powershell -ExecutionPolicy ByPass -c "irm https://claude.ai/install.ps1 | iex"' },
  },
  {
    id: 'codex', label: 'Codex', account: 'ChatGPT plan or API key',
    installDocs: 'https://github.com/openai/codex',
    installers: {
      posix: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh',
      windows: 'powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"',
    },
  },
  {
    id: 'opencode', label: 'OpenCode', account: 'Free models, no account needed',
    note: 'Some of its free models may use what you send to improve them.',
    installDocs: 'https://opencode.ai/docs',
    installers: {
      posix: 'curl -fsSL https://opencode.ai/v2/install | bash',
      windows: 'npm install -g @opencode/cli',
    },
  },
  {
    id: 'pi', label: 'Pi', account: 'Subscription or API key',
    installDocs: 'https://pi.dev/docs/latest/quickstart',
    installers: {
      posix: 'curl -fsSL https://pi.dev/install.sh | sh',
      windows: 'powershell -c "irm https://pi.dev/install.ps1 | iex"',
    },
  },
  {
    id: 'copilot-cli', label: 'GitHub Copilot CLI', account: 'GitHub Copilot plan, free or paid',
    installDocs: 'https://docs.github.com/en/copilot/how-tos/set-up/install-copilot-cli',
    installers: {
      posix: 'curl -fsSL https://gh.io/copilot-install | bash',
      windows: 'winget install GitHub.Copilot',
    },
  },
  {
    id: 'qwen-code', label: 'Qwen Code', reportsTokens: false, account: 'Qwen subscription or API key',
    installDocs: 'https://github.com/QwenLM/qwen-code',
    installers: {
      posix: 'curl -fsSL https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.sh | bash',
      windows: 'powershell -ExecutionPolicy ByPass -c "irm https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.ps1 | iex"',
    },
  },
  {
    id: 'cline', label: 'Cline', reportsTokens: false, account: 'API key or local model',
    installDocs: 'https://docs.cline.bot/getting-started/installing-cline',
    installers: {
      posix: 'npm install -g cline',
      windows: 'npm install -g cline',
    },
  },
  {
    id: 'gemini-cli', label: 'Gemini CLI', account: 'Paid Gemini key or Code Assist licence',
    installDocs: 'https://github.com/google-gemini/gemini-cli',
    installers: {
      posix: 'npm install -g @google/gemini-cli',
      windows: 'npm install -g @google/gemini-cli',
    },
  },
  {
    id: 'cursor-agent', label: 'Cursor', reportsTokens: false, account: 'Cursor account',
    installDocs: `${RUNNERS_DOC}#supported-agents`,
  },
  {
    id: 'goose', label: 'goose', reportsTokens: false, account: 'API key or local model',
    installDocs: 'https://goose-docs.ai/docs/getting-started/installation',
    installers: {
      posix: 'curl -fsSL https://github.com/aaif-goose/goose/releases/download/stable/download_cli.sh | bash',
    },
  },
  {
    id: 'antigravity-cli', label: 'Antigravity CLI', account: 'Google account, free or paid',
    installDocs: 'https://antigravity.google/docs/cli',
    installers: {
      posix: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
      windows: 'powershell -ExecutionPolicy ByPass -c "irm https://antigravity.google/cli/install.ps1 | iex"',
    },
  },
  {
    id: 'deepseek-harness', label: 'DeepSeek Harness', plansOnKey: ['deepseek', 'openrouter'], reportsTokens: false, account: 'DeepSeek or OpenRouter API key',
    installDocs: `${RUNNERS_DOC}#deepseek-harness`,
  },
  {
    id: 'grok-build', label: 'Grok Build', plansOnKey: ['openrouter'], account: 'OpenRouter API key',
    installDocs: `${RUNNERS_DOC}#grok-build`,
  },
  {
    id: 'kimi-code', label: 'Kimi Code', plansOnKey: OPENAI_COMPATIBLE, reportsTokens: false, account: 'API key',
    installDocs: 'https://moonshotai.github.io/kimi-code/en/guides/getting-started.html',
    installers: {
      posix: 'curl -fsSL https://code.kimi.ai/kimi-code/install.sh | bash',
      windows: 'powershell -ExecutionPolicy ByPass -c "irm https://code.kimi.ai/kimi-code/install.ps1 | iex"',
    },
  },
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
