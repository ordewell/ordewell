import { TaskModeUnsupportedError, type AgentAdapter, type AgentProcessDeps, type TaskModeAgentAdapter } from './AgentAdapter';
import { ClaudeCodeAdapter } from './ClaudeCodeAdapter';
import { CodexAdapter } from './CodexAdapter';
import { OpenCodeAdapter } from './OpenCodeAdapter';
import { PiAdapter } from './PiAdapter';
import { CLAUDE_ORDEWELL } from './claudeOrdewell';
import { CODEX_ORDEWELL } from './codexOrdewell';
import { OPENCODE_ORDEWELL } from './openCodeOrdewell';
import { PI_ORDEWELL } from './piOrdewell';
import type { OrdewellToolBinding } from './ordewellBinding';
import type { RepoConfigReader } from './repoConfig';
import type { KeySignInRoute } from '../signInHint';
import { CLAUDE_REPO_CONFIG } from './claudeRepoConfig';
import { CODEX_REPO_CONFIG } from './codexRepoConfig';
import { OPENCODE_REPO_CONFIG } from './openCodeRepoConfig';
import { PI_REPO_CONFIG } from './piRepoConfig';
import { CLAUDE_LIMITS, claudeUsageLimitReset } from './claudeUsageLimit';
import { CODEX_LIMITS, codexUsageLimitReset } from './codexUsageLimit';
import type { LimitMessages } from './limitMessages';
import { OPENCODE_LIMITS, openCodeUsageLimitReset } from './openCodeLimitMessages';
import { PI_LIMITS, piUsageLimitReset } from './piUsageLimit';
import { acpConnector, type AcpKeyRoute } from './acpProfiles';
import { COPILOT_CLI_PROFILE } from './copilotProfile';
import { QWEN_CODE_PROFILE } from './qwenProfile';
import { CLINE_PROFILE } from './clineProfile';
import { GEMINI_CLI_PROFILE } from './geminiProfile';
import { CURSOR_AGENT_PROFILE } from './cursorProfile';
import { GOOSE_PROFILE } from './gooseProfile';
import { ANTIGRAVITY_CLI_PROFILE } from './antigravityProfile';
import { DEEPSEEK_HARNESS_PROFILE } from './deepseekHarnessProfile';
import { GROK_BUILD_PROFILE } from './grokProfile';
import { KIMI_CODE_PROFILE } from './kimiProfile';
import { OrdewellAdapter } from './ordewell/OrdewellAdapter';
import { ORDEWELL_REPO_CONFIG } from './ordewell/repoConfig';
import { prefixedToolNames } from './ordewellBinding';
import type { AiProvider } from '../../interfaces/IConfig';
import { PROVIDER_RUNNER_IDS } from '../providerRunners';
import { accountEnv, runnerLabel } from '../RunnerAccounts';
import { baseRunnerOf } from '../runnerAccountIds';
import { workspaceEnvOf } from '../workspaceEnv';
import type { NativeShellSupport } from './nativeShell';
import type { AccountLimitAccount, AccountLimitCollector } from '../AccountLimitMonitor';
import { CODEX_MANIFEST } from '../../plugins/builtin/codex.manifest';
import type { RunnerContainer } from '../container/containerRunners';
import { CLAUDE_CONTAINER } from './claudeContainer';
import { CODEX_CONTAINER } from './codexContainer';
import { OPENCODE_CONTAINER } from './openCodeContainer';
import { claudeAccountLimitCollector } from './claudeAccountLimits';
import { codexAccountLimitCollector } from './codexAccountLimits';
import { openCodeGoAccountLimitCollector } from './openCodeGoLimits';

/**
 * How, if ever, a key saved in Ordewell reaches a runner (ADR-0060, R9).
 * `never`: the agent signs in on its own, and no saved key is handed to it
 * (a child inherits none Ordewell set itself either, #511). `route`: only
 * through its declared route, which reaches a vendor the agent speaks, pins
 * the endpoint, turns the agent's telemetry off, and stands aside for the
 * agent's own sign-in. `in-process`: the built-in runner, which is the key's
 * own runner (ADR-0070).
 */
export type KeyGrant =
  | { kind: 'never'; why: string }
  | { kind: 'route'; route: AcpKeyRoute }
  | { kind: 'in-process' };

/**
 * The agents a runner's planner explores with inside its own turn (ADR-0037
 * R5). `own`: its own subagent tool, confirmed inside the envelope, by the name
 * its model knows it by. `ordewell`: its own are withheld and Ordewell's
 * research agent stands in, served over MCP where the session can run one
 * (ADR-0026, ADR-0066). `none`: it has none, or each start withholds them, so
 * it delegates to research tasks.
 */
export type PlannerAgents = { kind: 'own'; name: string } | { kind: 'ordewell' } | { kind: 'none' };

/** Where an account-limit read runs, and whose account it reads. */
export interface AccountLimitSource {
  /** Installed, not enabled: an account's limits are worth showing before its agent is given a task. */
  isInstalled(): Promise<boolean>;
  /** The workspace whose environment picks the account (ADR-0016). */
  workspaceRoot(): string | undefined;
  /** A runner account to read instead of the agent's default sign-in (ADR-0082). */
  account?: AccountLimitAccount;
}

/**
 * One runner's connector: the adapter that drives it over its programmatic
 * protocol, as a task's runner (ADR-0018, C1) and, where `plans` says so, as a
 * planner (ADR-0009). It answers every question core asks about a runner, so a
 * field is optional only where its absence is itself the answer for most.
 */
export interface RunnerConnector {
  create(deps: AgentProcessDeps): TaskModeAgentAdapter;
  /** How, if ever, a key saved in Ordewell reaches the runner. */
  keyGrant: KeyGrant;
  /**
   * Whether the adapter can also plan. A connector can run tasks before it
   * can plan: the planner's envelope and read-only roles are their own work,
   * so a runner without them gets no harness planner and says why.
   */
  plans: boolean;
  /** The agents its planner explores with in its turn; `none` for a runner that does not plan. */
  plannerAgents: PlannerAgents;
  /** Whether its planner may be offered its own shell (ADR-0036 N2); `unchecked` until its live checks have run. */
  nativeShell: NativeShellSupport;
  /** How the adapter hands its runner the Ordewell MCP server (ADR-0022), without which it can neither run a task nor plan. */
  ordewellTools: OrdewellToolBinding;
  /** What the runner would load from a repository, which Ordewell reads for its planner instead (ADR-0028). */
  repoConfig: RepoConfigReader;
  /**
   * The runner uses its Ordewell token only once a prompt runs, so its first
   * turn is the attach check and a planner spawns it with that turn, not
   * before (ADR-0060, R5). Absent: it attaches as its session opens.
   */
  attachesOnFirstTurn?: boolean;
  /** What the runner says when a limit stops it, and what each message means for its task. */
  limits: LimitMessages;
  /**
   * When the runner's usage limit resets, read from the tail of what it
   * printed as it stopped; null when the wording names no time. Absent for a
   * runner that prints none of its own — OpenCode passes its provider's error
   * text through. May throw on a time it cannot place.
   */
  usageLimitReset?(tail: string, now: Date): Date | null;
  /**
   * How long its prompt cache lasts: the shortest it may be, so a wake that
   * counts on it finds its prefix warm (ADR-0057 R4). Absent where it depends
   * on a provider Ordewell cannot see.
   */
  promptCacheTtlMs?: number;
  /**
   * The collector that reads its account's plan limits (ADR-0051); null for a
   * runner Ordewell reads none for. The collector is null for an account of a
   * runner whose reader knows only the default sign-in.
   */
  accountLimits: ((source: AccountLimitSource) => AccountLimitCollector | null) | null;
  /** What a task's container needs to run it (ADR-0059); null for a runner not proven in one, whose tasks a container refuses. */
  container: RunnerContainer | null;
  /** A key in Ordewell that signs the runner in, besides its own login. */
  signInRoute?: KeySignInRoute;
  /**
   * The oldest agent version this connector was checked against. An ACP
   * profile declares it for `initialize`'s `agentInfo.version`; discovery also
   * compares what the CLI's `--version` prints, so a too-old agent is listed
   * unavailable with its reason before a planner is picked (ADR-0060).
   */
  minVersion?: string;
  /**
   * Whether a task started under these variables, on that model, runs on the key Ordewell
   * hands it rather than on the agent's own sign-in (an ACP profile's key
   * route, ADR-0060 R9). Absent: it never runs on one.
   */
  handsKey?(env: Readonly<Record<string, string | undefined>>, model?: string): boolean;
  /** Where such a task's key goes: the endpoint it is pinned to; undefined where it is handed none. */
  keyEndpoint?(env: Readonly<Record<string, string | undefined>>): string | undefined;
}

/** Claude's default, and what an API login gets; a subscription's runs recorded here write the hour-long kind. OpenAI's, which Codex uses, is 5 to 10 minutes idle. */
const FIVE_MINUTES = 5 * 60_000;

// In-process (ADR-0070): no MCP client, so its tools carry their own names,
// nothing it asks is an Ordewell tool's request, and it is attached once started.
const IN_PROCESS_TOOLS: OrdewellToolBinding = {
  ...prefixedToolNames(''),
  plannerHidden: () => [],
  isOrdewellAsk: () => false,
  attachState: (status) => (status === 'connected' ? 'connected' : 'failed'),
};

/**
 * The built-in runner on one provider (ADR-0070). It never plans: a planner on
 * that provider is the API planner, under the same id. It has no sign-in route
 * either: a provider with no key has no runner to sign in.
 */
function providerRunnerConnector(provider: AiProvider): RunnerConnector {
  return {
    create: (deps) => new OrdewellAdapter(provider, deps),
    keyGrant: { kind: 'in-process' },
    plans: false,
    plannerAgents: { kind: 'none' },
    nativeShell: { kind: 'unchecked' },
    ordewellTools: IN_PROCESS_TOOLS,
    repoConfig: ORDEWELL_REPO_CONFIG,
    accountLimits: null,
    container: null,
    limits: { messages: [], none: 'Its limit is a field, not words: the model client classes the provider\'s status and code (ModelError), with the reset the provider gave.' },
  };
}

/**
 * The agents that take a provider key only from their own login: each prefers
 * a key in its environment to the account the user chose for it (Claude Code
 * `ANTHROPIC_API_KEY` to its subscription, Codex `OPENAI_API_KEY` to its
 * ChatGPT sign-in, #511), and OpenCode and Pi sign in to each provider through
 * their own login and config, so a saved key handed to one would bill an
 * account the user did not choose for it.
 */
const NEVER = {
  claude: { kind: 'never', why: 'Claude Code signs in on its own: a saved key would replace its subscription or the key the user gave it.' },
  codex: { kind: 'never', why: 'Codex signs in on its own: a saved key would replace its ChatGPT sign-in or the key the user gave it.' },
  opencode: { kind: 'never', why: 'OpenCode signs in to each provider through its own login and config.' },
  pi: { kind: 'never', why: 'Pi signs in to each provider through its own login and config.' },
} as const satisfies Record<string, KeyGrant>;

/**
 * The runners Ordewell drives over their own protocols, by runner id. Being
 * here is what gives a runner a task-mode connector, and with `plans` a
 * harness planner; a runner that is not here cannot run tasks at all. An ACP
 * runner plans only when its profile claims the role on evidence (ADR-0060, R3).
 */
export const CONNECTORS: Readonly<Record<string, RunnerConnector>> = {
  'claude-code': {
    create: (deps) => new ClaudeCodeAdapter(deps),
    keyGrant: NEVER.claude,
    plans: true,
    plannerAgents: { kind: 'own', name: 'your Agent tool' },
    // Checked live on 2026-10-21 on macOS 26, as OpenCode's was.
    nativeShell: { kind: 'checked', since: '2.1.304', before: '2.2.0', platforms: ['darwin'] },
    ordewellTools: CLAUDE_ORDEWELL,
    repoConfig: CLAUDE_REPO_CONFIG,
    limits: CLAUDE_LIMITS,
    usageLimitReset: claudeUsageLimitReset,
    promptCacheTtlMs: FIVE_MINUTES,
    accountLimits: claudeAccountLimitCollector,
    container: CLAUDE_CONTAINER,
  },
  codex: {
    create: (deps) => new CodexAdapter(deps),
    keyGrant: NEVER.codex,
    plans: true,
    // Its multi-agent tool, on by default (codex-cli 0.167.0; its `features.multi_agent`).
    plannerAgents: { kind: 'own', name: 'your spawn_agent tool' },
    nativeShell: {
      kind: 'settled',
      why: (platform) => (platform === 'win32'
        ? "On Windows Codex plans with its own shell off, since its sandbox there cannot keep a command off the network, and runs every command through Ordewell's (ADR-0010)."
        : 'Codex already runs its own shell, read-only and without the network (ADR-0026), so this setting changes nothing for it.'),
    },
    ordewellTools: CODEX_ORDEWELL,
    repoConfig: CODEX_REPO_CONFIG,
    limits: CODEX_LIMITS,
    usageLimitReset: codexUsageLimitReset,
    promptCacheTtlMs: FIVE_MINUTES,
    // Over the same app-server its model discovery uses (ADR-0004).
    accountLimits: (source) => codexAccountLimitCollector({ ...CODEX_MANIFEST.modelDiscovery.appServer, ...source }),
    container: CODEX_CONTAINER,
  },
  opencode: {
    create: (deps) => new OpenCodeAdapter(deps),
    keyGrant: NEVER.opencode,
    plans: true,
    plannerAgents: { kind: 'ordewell' },
    nativeShell: { kind: 'checked', since: '2.0.32', before: '2.1.0', platforms: ['darwin'], unreported: 'OpenCode 1.x' },
    ordewellTools: OPENCODE_ORDEWELL,
    repoConfig: OPENCODE_REPO_CONFIG,
    limits: OPENCODE_LIMITS,
    usageLimitReset: openCodeUsageLimitReset,
    accountLimits: ({ account, ...source }) => (account ? null : openCodeGoAccountLimitCollector(source)),
    container: OPENCODE_CONTAINER,
  },
  pi: {
    create: (deps) => new PiAdapter(deps),
    keyGrant: NEVER.pi,
    plans: true,
    // Pi has none to withhold: it starts with read/grep/find/ls and Ordewell's tools.
    plannerAgents: { kind: 'none' },
    nativeShell: { kind: 'unchecked' },
    ordewellTools: PI_ORDEWELL,
    repoConfig: PI_REPO_CONFIG,
    limits: PI_LIMITS,
    usageLimitReset: piUsageLimitReset,
    accountLimits: null,
    container: null,
    // The version its recordings were made with (#78).
    minVersion: '1.5.2',
  },
  'copilot-cli': acpConnector(COPILOT_CLI_PROFILE),
  'qwen-code': acpConnector(QWEN_CODE_PROFILE),
  cline: acpConnector(CLINE_PROFILE),
  'gemini-cli': acpConnector(GEMINI_CLI_PROFILE),
  'cursor-agent': acpConnector(CURSOR_AGENT_PROFILE),
  goose: acpConnector(GOOSE_PROFILE),
  'antigravity-cli': acpConnector(ANTIGRAVITY_CLI_PROFILE),
  'deepseek-harness': acpConnector(DEEPSEEK_HARNESS_PROFILE),
  'grok-build': acpConnector(GROK_BUILD_PROFILE),
  'kimi-code': acpConnector(KIMI_CODE_PROFILE),
  ...Object.fromEntries(PROVIDER_RUNNER_IDS.map((provider) => [provider, providerRunnerConnector(provider)])),
};

/**
 * The connector for a runner id; undefined for an unknown id (including
 * `toString`). An account's runner is driven by its agent's connector
 * (ADR-0082): only the sign-in it runs under differs.
 */
export function connectorFor(runner: string): RunnerConnector | undefined {
  const agent = baseRunnerOf(runner);
  return Object.hasOwn(CONNECTORS, agent) ? CONNECTORS[agent] : undefined;
}

/**
 * `deps` for a process of `runner`: for an account's runner, every spawn's
 * workspace variables with the account's on top, so the variable that moves
 * the agent's sign-in names the account's folder even where the workspace's
 * `.envrc` names another (ADR-0082). Throws for an account this machine does
 * not hold, rather than start the agent on its default sign-in.
 */
export function accountProcessDeps(runner: string, deps: AgentProcessDeps): AgentProcessDeps {
  const account = accountEnv(runner);
  if (Object.keys(account).length === 0) return deps;
  const workspace = deps.workspaceEnv ?? workspaceEnvOf;
  return { ...deps, workspaceEnv: async (cwd) => ({ ...(await workspace(cwd)), ...account }) };
}

/** A harness planner for a runner, or null when the runner cannot plan. */
export function createPlannerAdapter(runner: string, deps: AgentProcessDeps): AgentAdapter | null {
  const connector = connectorFor(runner);
  return connector?.plans ? connector.create(accountProcessDeps(runner, deps)) : null;
}

/** Whether a runner can also be the planner (ADR-0009): its connector plans. */
export function runnerPlans(runner: string): boolean {
  return connectorFor(runner)?.plans === true;
}

/** Whether Ordewell can run a runner's tasks (ADR-0018, S3). */
export function supportsTaskMode(runner: string): boolean {
  return connectorFor(runner) !== undefined;
}

/** The adapter that drives one task. Throws {@link TaskModeUnsupportedError} for a runner without a connector. */
export function createTaskAdapter(runner: string, deps: AgentProcessDeps): TaskModeAgentAdapter {
  const connector = connectorFor(runner);
  if (!connector) throw new TaskModeUnsupportedError(runner, runnerLabel(runner));
  return connector.create(accountProcessDeps(runner, deps));
}
