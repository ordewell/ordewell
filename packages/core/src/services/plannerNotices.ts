import type { AiProvider, PlannerBackendId } from '../interfaces/IConfig';
import { VENDORS } from './apiProviders';
import type { RunnerId } from '../models/Task';
import { RUNNER_CATALOG, RUNNER_LABELS } from './runnerCatalog';

/*
 * Planner wording every surface shows as it is, kept apart from the readiness
 * check so the browser-side surfaces (the chat webview, the desktop renderer)
 * import it too: this module reads only the vendor and runner tables.
 */

/**
 * What a planner's model reads as while none is picked: for a coding agent a
 * working state, its own default model, never a missing setting.
 */
export const AGENT_DEFAULT_MODEL = 'agent default';

/**
 * The one line a surface's first screen shows when a found key is not used
 * for planning because a detected coding agent plans (ADR-0076), so the user
 * learns which planner is active, why, and where to change it. `pickPlanner`
 * is the surface's own spelling of the planner picker.
 */
export function describeUnusedPlanningKey(agent: PlannerBackendId, vendor: AiProvider, pickPlanner: string): string {
  const label = VENDORS[vendor]?.label ?? vendor;
  const found = vendor === 'openai_compatible' ? `${label} endpoint` : `${label} key`;
  const article = /^[aeiou]/i.test(found) ? 'An' : 'A';
  return `Planning with ${RUNNER_LABELS[agent] ?? agent}. ${article} ${found} was found and is not used for planning; ${pickPlanner} changes that.`;
}

/** All a surface says at first where nothing can plan; the two ways in follow it. */
export const NEEDS_AGENT_OR_KEY = 'Ordewell needs a coding agent or an API key to start.';

/** One agent of the list a person chooses from, with what choosing it shows. */
export interface AgentInstallChoice {
  runner: RunnerId;
  label: string;
  /** The vendor's own setup page, for every other way in and for the sign-in. */
  docs: string;
  /** What it needs to run, in a few words. */
  account: string;
  /** What to know before choosing it. */
  note?: string;
  /** Absent where only the guide says how. */
  command?: string;
  /** What the command itself needs first. */
  needs?: string;
  /** What is left to do once it is installed. */
  next: string;
}

/** Every supported agent and how to install it on `platform`, in picker order. */
export function agentInstallChoices(platform: 'posix' | 'windows'): AgentInstallChoice[] {
  return RUNNER_CATALOG.map(({ id, label, account, note, installers, installDocs, plansOnKey }) => {
    const command = installers?.[platform];
    return {
      runner: id,
      label,
      account,
      ...(note ? { note } : {}),
      ...(command ? { command } : {}),
      ...(command?.startsWith('npm ') ? { needs: 'Needs Node.js.' } : {}),
      docs: installDocs,
      next: plansOnKey ? 'Then add its API key in Ordewell.' : 'Then start it once in a terminal and sign in if it asks.',
    };
  });
}
