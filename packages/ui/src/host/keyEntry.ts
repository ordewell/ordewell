import type { AiProvider } from '@ordewell/core';
import { VENDORS } from '@ordewell/core/plan-utils';

/**
 * The key entry (ADR-0052): one vendor, one secret. The key never leaves the
 * host's dialog until it is resolved to the caller, which writes it through
 * the daemon and drops it (ADR-0061). Custom is set up by its endpoint
 * instead, so it asks for that URL, and its key is optional.
 */
export interface KeyEntryRequest {
  /** The vendor a runner's key route names; absent asks which vendor. */
  provider?: AiProvider;
  /** The agent this key signs in, so the person knows what they are configuring. */
  runnerLabel?: string;
}

export interface KeyEntryAnswer {
  provider: AiProvider;
  /** Empty only for Custom, whose endpoint may take no key. */
  key: string;
  /** Custom's endpoint, which is what sets it up. */
  baseUrl?: string;
}

/**
 * The settings write an answer is, the one every key entry of the app sends.
 * Custom's key is sent even empty: an empty one takes the key saved before
 * away, which the endpoint just set must not be sent (`removesCredential`).
 */
export function keyEntryEnv(answer: KeyEntryAnswer): Record<string, string> {
  const meta = VENDORS[answer.provider];
  if (answer.baseUrl !== undefined && meta.baseUrlEnvVar) return { [meta.baseUrlEnvVar]: answer.baseUrl, [meta.apiKeyEnvVar]: answer.key };
  return answer.key ? { [meta.apiKeyEnvVar]: answer.key } : {};
}

const listed = (saved: unknown, field: string): unknown[] => {
  const value = typeof saved === 'object' && saved !== null ? Reflect.get(saved, field) : undefined;
  return Array.isArray(value) ? value : [];
};

/** Why the daemon's answer to {@link keyEntryEnv}'s write is no save (`rejectedEnvKeys`), or undefined when it took it. */
export function keyEntryRefusal(saved: unknown, provider: AiProvider): string | undefined {
  const rejected = listed(saved, 'rejectedEnvKeys');
  const meta = VENDORS[provider];
  if (rejected.includes(meta.apiKeyEnvVar)) return `The daemon refused the ${meta.label} key.`;
  if (meta.baseUrlEnvVar && rejected.includes(meta.baseUrlEnvVar)) return `The daemon refused the ${meta.label} endpoint.`;
  return undefined;
}

/**
 * What to tell the person when the daemon took a key it could not save
 * (`unsavedEnvKeys`): the desktop app has no file of its own, so the key
 * lasts as long as that daemon does. Undefined when it was saved. Custom's
 * endpoint is named first: its key may be one the write only took away.
 */
export function unsavedKeyWarning(saved: unknown, provider: AiProvider): string | undefined {
  const unsaved = listed(saved, 'unsavedEnvKeys');
  const meta = VENDORS[provider];
  const what = meta.baseUrlEnvVar && unsaved.includes(meta.baseUrlEnvVar) ? 'endpoint' : unsaved.includes(meta.apiKeyEnvVar) ? 'key' : undefined;
  if (!what) return undefined;
  return `The ${meta.label} ${what} is in use, but it could not be saved to ~/.ordewell/.env: once Ordewell restarts, set it again.`;
}

const PLANNER_CHOICE_KEYS = ['AI_PROVIDER', 'ORCHESTRATOR_MODEL', 'ORDEWELL_PLANNER_EFFORT'];

/**
 * What to tell the person when the daemon could not save the default planner
 * choice or Parallel tasks (`unsavedEnvKeys`, on a write's answer or a
 * settings read): it holds until that daemon ends, and the next start goes
 * back to what the file holds. Undefined when nothing of them is unsaved.
 */
export function unsavedChoiceWarning(settings: unknown): string | undefined {
  const unsaved = listed(settings, 'unsavedEnvKeys');
  const what = [
    ...(PLANNER_CHOICE_KEYS.some((key) => unsaved.includes(key)) ? ['default planner'] : []),
    ...(unsaved.includes('ORDEWELL_MAX_PARALLEL') ? ['Parallel tasks setting'] : []),
  ];
  if (what.length === 0) return undefined;
  const one = what.length === 1;
  return `The ${what.join(' and the ')} ${one ? 'is' : 'are'} in use, but could not be saved to ~/.ordewell/.env: once Ordewell restarts, set ${one ? 'it' : 'them'} again.`;
}

/**
 * The next step when the saved key's vendor now plans with no model picked:
 * an API planner has no default model, so the first goal would be refused for
 * want of one. Undefined while a coding agent still plans, or the vendor has
 * its model (ADR-0076).
 */
export function vendorNowPlansNote(saved: unknown, provider: AiProvider): string | undefined {
  const answer = saved !== null && typeof saved === 'object' ? saved as Record<string, unknown> : {};
  if (answer.aiProvider !== provider || answer.orchestratorModel) return undefined;
  return `${VENDORS[provider].label} now plans. Pick its planner model in Settings, under Planner, before your first goal.`;
}
