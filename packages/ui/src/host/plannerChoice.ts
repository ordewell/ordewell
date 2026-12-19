import type { PlannerBackendId, SessionPlannerChoice, SettingsResponse } from '@ordewell/core';

/** One planner pick, from the chat's picker or the Settings tab: the planner, or its model and effort. */
export interface PlannerChange {
  provider?: string;
  model?: string;
  effort?: string;
}

type PlannerShown = Pick<SettingsResponse, 'aiProvider' | 'orchestratorModel' | 'plannerThinkingEffort'>;

/**
 * The planner choice of a session the daemon does not hold yet (ADR-0085): a
 * pick made before the first message has no session to be saved in, and
 * writing it as the daemon's default would move the new session of every
 * other window. So this window keeps it, shows it in place of the default,
 * and the first message starts the session with it.
 */
export class HeldPlannerChoice {
  private choice: SessionPlannerChoice | null = null;
  /** Picks made in the session after the window left it, its first message out: owed to it, in order. */
  private owed: PlannerChange[] = [];
  private stage: 'holding' | 'released' = 'holding';

  /** What the first message sends as `planner`; null when nothing was picked and the session takes the default. */
  get current(): SessionPlannerChoice | null {
    return this.choice;
  }

  /** The session exists on the daemon now: a pick made in it is written there. */
  get released(): boolean {
    return this.stage === 'released';
  }

  /**
   * A pick made in the session that reached here only after the window left
   * it, its first message out. The pickers it was made in are gone, so it is
   * not taken over what they showed: the session is sent it as it is, once
   * it exists, for the daemon to judge on that session's planner.
   */
  owe(change: PlannerChange): void {
    this.owed.push(change);
  }

  /**
   * The daemon holds the session now: what was picked while it was being
   * created is owed to it, the held choice first, and nothing is held any more.
   */
  release(): { choice: SessionPlannerChoice | null; owed: PlannerChange[] } {
    const released = { choice: this.choice, owed: this.owed };
    this.clear();
    this.stage = 'released';
    return released;
  }

  /**
   * Take a pick over what is shown. A planner alone names no model, as a pick
   * on a held session does, so the daemon recalls that planner's own; a
   * model is a pair with its effort, and with the planner it was listed for
   * where the pick names one (ADR-0009); an effort keeps the model shown.
   */
  pick(shown: PlannerShown, change: PlannerChange): void {
    const provider = (change.provider ?? shown.aiProvider) as PlannerBackendId;
    if (change.model !== undefined) {
      this.choice = { provider, ...(change.model ? { model: change.model } : {}), ...(change.effort ? { effort: change.effort } : {}) };
      return;
    }
    if (change.provider !== undefined) {
      if (this.choice?.provider !== provider) this.choice = { provider };
      return;
    }
    if (change.effort !== undefined) {
      this.choice = { provider, ...(shown.orchestratorModel ? { model: shown.orchestratorModel } : {}), ...(change.effort ? { effort: change.effort } : {}) };
    }
  }

  clear(): void {
    this.choice = null;
    this.owed = [];
  }

  /**
   * The daemon's answer for its default, with the held pick in its place. A
   * planner picked without a model shows the one the daemon recalls for it
   * (its `plannerModels`), as the session will start with.
   */
  shownOn<T extends PlannerShown & Partial<Pick<SettingsResponse, 'plannerModels' | 'unusedPlanningKey'>>>(settings: T): T {
    const choice = this.choice;
    if (!choice) return settings;
    const recalled = choice.model === undefined
      ? settings.plannerModels?.[choice.provider] ?? (choice.provider === settings.aiProvider ? { model: settings.orchestratorModel, effort: settings.plannerThinkingEffort } : undefined)
      : undefined;
    // The user named the planner, so the daemon's word on a passed-over key is not for it.
    const shown: T = { ...settings };
    delete shown.unusedPlanningKey;
    return {
      ...shown,
      aiProvider: choice.provider,
      orchestratorModel: choice.model ?? recalled?.model ?? '',
      plannerThinkingEffort: choice.model === undefined ? recalled?.effort ?? '' : choice.effort ?? '',
    } as T;
  }
}

function envOf(body: Record<string, unknown>): Record<string, unknown> | undefined {
  const env = body.env;
  return typeof env === 'object' && env !== null && !Array.isArray(env) ? env as Record<string, unknown> : undefined;
}

const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

/**
 * A `settings.update` body split into its planner pick, in the keys the daemon
 * takes for one (ADR-0085's contract 4), and every other change it carries.
 */
export function splitPlannerChange(body: Record<string, unknown>): { change: PlannerChange | null; rest: Record<string, unknown> } {
  const env = envOf(body);
  const provider = text(env?.AI_PROVIDER);
  const model = text(body.orchestratorModel) ?? text(env?.ORCHESTRATOR_MODEL);
  const effort = text(body.plannerThinkingEffort) ?? text(env?.ORDEWELL_PLANNER_EFFORT);
  const rest = { ...body };
  delete rest.orchestratorModel;
  delete rest.plannerThinkingEffort;
  delete rest.env;
  if (env) {
    const others = { ...env };
    for (const key of ['AI_PROVIDER', 'ORCHESTRATOR_MODEL', 'ORDEWELL_PLANNER_EFFORT']) delete others[key];
    if (Object.keys(others).length > 0) rest.env = others;
  }
  if (provider === undefined && model === undefined && effort === undefined) return { change: null, rest: body };
  return {
    change: { ...(provider !== undefined ? { provider } : {}), ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}) },
    rest,
  };
}

/** A pick as the `settings.update` body that saves it to a session the daemon holds. */
export function plannerBody(change: PlannerChange): Record<string, unknown> {
  return {
    ...(change.provider !== undefined ? { env: { AI_PROVIDER: change.provider } } : {}),
    ...(change.model !== undefined ? { orchestratorModel: change.model } : {}),
    ...(change.effort !== undefined ? { plannerThinkingEffort: change.effort } : {}),
  };
}
