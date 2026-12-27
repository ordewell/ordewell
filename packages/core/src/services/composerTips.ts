import { uiText } from '../i18n';
import { isProviderRunner } from './providerRunners';

/**
 * The tips an empty planner chat composer shows (#137), one table for every
 * surface so the TUI and the webview agree on the wording and how often each
 * comes round. A surface offers only the tips for the commands it answers.
 */

/** What a surface knows that decides whether a tip is news; a fact it leaves out is unknown. */
export interface ComposerTipContext {
  /**
   * Whether a provider runner is set up: a provider's key, or Custom's
   * endpoint. A key that serves the planner alone (Perplexity's) is not one.
   */
  providerKeySet?: boolean;
}

/**
 * The key tip's fact, one rule for every surface. Either list can be the first
 * to show a provider runner (ADR-0070): a configured provider that has one,
 * or the runner itself. That none is set up waits for both to have answered.
 */
export function keyTipContext(
  providers: { ids: readonly string[]; known: boolean },
  runners: { ids: readonly string[]; known: boolean },
): ComposerTipContext {
  if (providers.ids.some(isProviderRunner) || runners.ids.some(isProviderRunner)) return { providerKeySet: true };
  return providers.known && runners.known ? { providerKeySet: false } : {};
}

export interface ComposerTip {
  /** The built-in planner chat command the tip names, without its slash. */
  command: string;
  /** How many times per cycle the tip comes round. */
  weight: number;
  /** Short enough to fit after the prompt and caret on an 80-column terminal. */
  text: string;
  /** Shown only while this holds of what the surface says; absent, always shown. */
  when?: (context: ComposerTipContext) => boolean;
}

export const COMPOSER_TIPS: readonly ComposerTip[] = [
  // A key is the way to the built-in runner (ADR-0070), so it is worth saying
  // until one is set, and noise after. Only a surface that says none is set
  // shows it: one that does not know offers nothing it might already have.
  // First, so it is the first tip someone with no key sees.
  { command: 'key-set', weight: 3, text: 'Tip: Add an API key with /key-set to run tasks on the built-in runner.', when: (context) => context.providerKeySet === false },
  // The per-runner model allowlist (ADR-0003) is the easiest command to miss.
  { command: 'allowlist', weight: 3, text: 'Tip: Use /allowlist to limit which models the planner assigns per runner.' },
  { command: 'planner', weight: 1, text: "Tip: Use /planner to pick the planner's harness, model and effort." },
  { command: 'runners', weight: 1, text: 'Tip: Use /runners to turn runners on or off.' },
  { command: 'settings', weight: 1, text: 'Tip: Use /settings for autonomy, supervisor, merging, autorun and more.' },
  { command: 'help', weight: 1, text: 'Tip: Use /help to list every command.' },
];

/**
 * One cycle of `tips`, each appearing exactly its weight times. Heavier tips
 * take their slots first, at the midpoints of equal shares of the free slots, so
 * raising a weight spreads it out instead of leaving it to run together at the
 * end of the cycle; where a tip outnumbers all the others, the touches it
 * cannot avoid are spread as evenly as the counts allow. The cycle starts on
 * the heaviest tip, so the first seq is the one the table weights most.
 */
export function tipCycle(tips: readonly ComposerTip[]): ComposerTip[] {
  const total = tips.reduce((sum, tip) => sum + Math.max(0, tip.weight), 0);
  if (total === 0) return [];
  const slots = new Array<ComposerTip | undefined>(total).fill(undefined);
  const order = tips
    .map((tip, index) => ({ tip, index }))
    .filter(({ tip }) => tip.weight > 0)
    .sort((a, b) => b.tip.weight - a.tip.weight || a.index - b.index);
  for (const { tip } of order) {
    const free = slots.flatMap((slot, at) => (slot === undefined ? [at] : []));
    for (let k = 0; k < tip.weight; k++) {
      slots[free[Math.floor(((k + 0.5) * free.length) / tip.weight)]] = tip;
    }
  }
  const cycle = slots.filter((tip): tip is ComposerTip => tip !== undefined);
  const start = cycle.indexOf(order[0].tip);
  return [...cycle.slice(start), ...cycle.slice(0, start)];
}

/**
 * The tip for the `seq`-th time the composer has been empty, among those for
 * the commands the surface answers and whose `when` holds of `context`, or
 * null when none is left. The same `seq` and context always give the same
 * tip, so the surface decides when a new one shows by when it moves `seq` on,
 * and its rendering stays a function of state.
 */
export function composerTip(seq: number, answers: ReadonlySet<string>, context: ComposerTipContext = {}): string | null {
  const cycle = tipCycle(COMPOSER_TIPS.filter((tip) => answers.has(tip.command) && (tip.when?.(context) ?? true)));
  if (cycle.length === 0) return null;
  return uiText(cycle[((seq % cycle.length) + cycle.length) % cycle.length].text);
}
