import {
  CLI_PROVIDERS, getProviderMeta, installedPlannerDetected, isPlannerBackend, listRunnerAccounts, PlannerChangeApplier, plannerBackendEntries, runnerForProvider, runnerReadiness,
  type PlannerBackendId, type PlannerChangeHost, type ModelResolver, type PlannerModelMemory,
  type PlannerSelectionChange, type PlannerSelectionResult, type PlannerUsability, type RunnerInstallation,
} from '@ordewell/core';
import type { VsCodeConfig } from './adapters/VsCodeConfig';
import { vsCodePlannerChoice } from './adapters/vsCodePlannerChoice';
import type { ChatViewProvider, PlannerBackend } from './providers/ChatViewProvider';

export interface PlannerSelectionDeps {
  config: VsCodeConfig;
  modelResolver: ModelResolver;
  plannerModelMemory: PlannerModelMemory;
  runnerInstallation: RunnerInstallation;
  chatProvider: ChatViewProvider;
  /** Push the chosen model and its provider label to the webview. */
  sendModelConfig: () => void;
  /** Refuse a switch to a coding agent whose readiness blocks a new pick (ADR-0052); absent, every switch is let through. */
  refuseBlockedRunner?: (runner: string) => Promise<void>;
  /** Whether who plans is the user's own choice or detected, not a guess made before detection answered; absent, it always is. */
  plannerKnown?: () => boolean;
  log: (msg: string) => void;
}

/** How long the planner list waits to be sent whole; past it, each agent is shown as it answers, so one that hangs holds back only itself. */
const WHOLE_LIST_MS = 300;

function agentStates(backends: PlannerBackend[]): string {
  return JSON.stringify(backends.map((backend) => [backend.id, backend.usable, backend.auth?.state]));
}

/**
 * Who plans, and with which model. The one owner of that transition, shared by
 * the webview pills and the `/planner` command, so neither can half-apply it.
 */
export class PlannerSelection {
  private readonly applier = new PlannerChangeApplier();
  private readonly host: PlannerChangeHost;
  /**
   * Each change and the state it publishes, one after another: the applier
   * orders the writes, but a publication still awaiting readiness could
   * otherwise reach the webview after a later pick's.
   */
  private changes: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: PlannerSelectionDeps) {
    this.host = {
      store: vsCodePlannerChoice(deps.config, deps.plannerModelMemory),
      catalogs: deps.modelResolver,
      ...(deps.refuseBlockedRunner ? { refuseBlockedRunner: deps.refuseBlockedRunner } : {}),
    };
  }

  /** The planners last sent, as {@link changed} compares them. */
  private sent: string | undefined;

  private inOrder<T>(work: () => Promise<T>): Promise<T> {
    const next = this.changes.then(work);
    this.changes = next.catch(() => undefined);
    return next;
  }

  /**
   * Every planner the user could pick, ready or not (ADR-0009). Harness
   * planners come first and are always listed — an uninstalled agent is shown
   * greyed with the reason, because discovering a missing CLI after typing a
   * goal is the failure the preflight exists to prevent. Vendor providers
   * follow, gated on a configured key exactly as `configuredProviders` defines
   * it.
   */
  async backends(): Promise<PlannerBackend[]> {
    await Promise.all(this.ask());
    return this.listed();
  }

  /** Every planner agent's latest verdict; one being asked again keeps its own until it has answered. */
  private readonly usability: Record<string, PlannerUsability> = {};

  /** Whether `provider`'s own agent has answered; a vendor has none to ask. */
  answered(provider: PlannerBackendId): boolean {
    const runner = runnerForProvider(provider);
    return !runner || this.usability[runner] !== undefined;
  }

  /** Ask every agent that plans, each on its own. */
  private ask(): Promise<void>[] {
    const agents = CLI_PROVIDERS.map((id) => runnerForProvider(id)!);
    // Each account of an agent that plans is a planner with a sign-in of its own (ADR-0082).
    const accounts = listRunnerAccounts();
    const planners = [...agents, ...accounts.filter((a) => agents.includes(a.runner)).map((a) => a.runnerId)];
    return planners.map(async (runner) => {
      this.usability[runner] = await this.deps.runnerInstallation.plannerUsability(runner);
    });
  }

  /** The planners as the agents have answered so far; one that never has is left out, unless it is `asking`, listed as being checked. */
  private listed(asking?: PlannerBackendId): PlannerBackend[] {
    const { usability } = this;
    const accounts = listRunnerAccounts();
    // Each agent's readiness, from the same probe and this window's discovery
    // answers its pick is judged by, for the pickers to word (ADR-0052).
    const unlisted = this.deps.modelResolver.getRunnerUnlisted();
    return plannerBackendEntries(usability, this.deps.config.configuredProviders, accounts).flatMap((entry) => {
      if (entry.kind !== 'harness' || !entry.runner) return [entry];
      const status = usability[entry.runner];
      if (status) return [{ ...entry, readiness: runnerReadiness(status, unlisted[entry.runner]) }];
      return entry.id === asking ? [{ ...entry, usable: true, reason: undefined, readiness: { kind: 'pending' as const } }] : [];
    });
  }

  /** Switch who plans, landing on what that backend remembers (ADR-0009). */
  async apply(provider: PlannerBackendId): Promise<void> {
    if (!getProviderMeta(provider)) return;
    await this.inOrder(async () => {
      try {
        await this.change({ provider });
      } catch (err) {
        // The pill the webview lit for this pick has to settle on what is true.
        await this.sendState().catch(() => undefined);
        throw err;
      }
      await this.publish(`Planner set to ${provider}`);
    });
  }

  /**
   * Switch backend, model and effort as one change — the `/planner` wizard's
   * last step. The pick is remembered, not recalled: it is what the user just
   * chose, so it has to win over whatever the memory held for the backend.
   */
  async applyChoice(provider: PlannerBackendId, modelId: string, effort: string): Promise<void> {
    if (!getProviderMeta(provider)) return;
    await this.inOrder(async () => {
      await this.change({ provider, model: modelId, effort });
      await this.publish(`Planner set to ${provider}, model ${modelId}`);
    });
  }

  /**
   * A model picked with no effort is a pick of the runner's default. A model
   * goes with the planner it was listed for, where the picker names it, so it
   * is never paired with another (ADR-0009).
   */
  async setModel(modelId: string, effort?: string, provider?: string): Promise<void> {
    await this.inOrder(async () => {
      await this.change({ ...(provider && isPlannerBackend(provider) ? { provider } : {}), model: modelId, effort: effort ?? '' });
      await this.publish(`Planner model set to ${modelId}`);
    });
  }

  /** Any change of who plans, from a slash command or a picker. */
  async pick(change: PlannerSelectionChange): Promise<void> {
    await this.inOrder(async () => {
      const { next } = await this.change(change);
      await this.publish(`Planner set to ${next.provider}, model ${next.model || '(none)'}, effort ${next.effort || 'default'}`);
    });
  }

  /** Core decides and applies; this host supplies only its storage (`vsCodePlannerChoice`). */
  private change(change: PlannerSelectionChange): Promise<PlannerSelectionResult> {
    return this.applier.apply(change, this.host);
  }

  private async publish(logLine: string): Promise<void> {
    this.deps.sendModelConfig();
    await this.sendState();
    this.deps.log(logLine);
  }

  /** Whether an agent was installed, removed, signed in or out since the webview was last sent the planners. */
  async changed(): Promise<boolean> {
    return agentStates(await this.backends()) !== this.sent;
  }

  async sendState(): Promise<void> {
    let sending = false;
    const asked = this.ask().map(async (answer) => {
      await answer;
      if (sending) this.send(false);
    });
    const all = Promise.all(asked);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<void>((resolve) => { timer = setTimeout(resolve, WHOLE_LIST_MS); }).then(() => {
      sending = true;
      this.send(false);
    });
    try {
      await Promise.race([all, waited]);
      await all;
    } finally {
      clearTimeout(timer);
      sending = false;
    }
    if (this.deps.plannerKnown?.() === false) await installedPlannerDetected();
    this.send(true);
  }

  /** Before every agent has answered, a list with none usable would read as none installed: that is not sent. */
  private send(whole: boolean): void {
    const backends = this.listed();
    if (!whole && !backends.some((b) => b.usable)) return;
    this.sent = agentStates(backends);
    // Read the choice only once readiness has answered: a refresh started
    // before a pick, unqueued, must not publish the planner it began with.
    // Until who plans is known none is named, rather than one the user may not have.
    const provider = whole || this.deps.plannerKnown?.() !== false ? this.deps.config.aiProvider : undefined;
    this.deps.chatProvider.setPlannerBackends(
      // The planner in use stays on show while its agent is still being asked: left out, it reads as gone.
      whole ? backends : this.listed(provider),
      provider ?? '',
      (provider && runnerForProvider(provider)) ?? undefined,
      this.deps.config.plannerThinkingEffort,
      this.deps.config.unusedPlanningKey() ?? undefined,
    );
  }
}
