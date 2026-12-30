import type { DisplayBlock } from '../conversation/blocks';
import { NOT_STARTED } from '../taskRow/status';

/**
 * What an empty planner chat composer says (#137), one table for every surface
 * so the TUI and the webview agree on the wording and how often each tip comes
 * round. A surface offers only the tips for the commands it answers.
 */

/** Where a person stands, as far as the surface knows it. */
export interface ComposerMoment {
  /** A run has been merged here: tips are for someone who has seen what they tune. */
  merged?: boolean;
  /** The planner asked something, and the answer goes here. */
  waiting?: boolean;
  /** A plan is there and nothing of it has run ({@link planDrafted}): what is typed next changes it. */
  planned?: boolean;
  /** The merge is the last thing that happened (`RunView.whatNext`). */
  whatNext?: boolean;
}

/**
 * Whether what is typed next answers the planner: the last thing said is a
 * whole reply of its own. A usage line may follow it, and streaming text is no
 * settled reply yet. A surface asks only while there is no plan.
 */
export function answersPlanner(blocks: readonly DisplayBlock[]): boolean {
  const last = [...blocks].reverse().find((block) => block.type === 'message');
  return last?.type === 'message' && last.role === 'planner' && !last.streaming;
}

interface DraftedTask { status: string; attempted?: boolean; subtasks?: readonly DraftedTask[] }

/** Whether there is a plan and no task of it has ever run. */
export function planDrafted(tasks: readonly DraftedTask[]): boolean {
  const untouched = (task: DraftedTask): boolean => !task.attempted && NOT_STARTED.has(task.status) && (task.subtasks ?? []).every(untouched);
  return tasks.length > 0 && tasks.every(untouched);
}

const INVITATION = 'Describe what you want to build, or type / for commands';
const WHAT_NEXT = 'What next?';
const CHANGE_THE_PLAN = 'Change the plan?';
export const REPLY_TO_PLANNER = 'Reply to the planner';

export interface ComposerTip {
  /** The built-in planner chat command the tip names, without its slash. */
  command: string;
  /** How many times per cycle the tip comes round. */
  weight: number;
  /** Short enough to fit after the prompt and caret on an 80-column terminal. */
  text: string;
}

export const COMPOSER_TIPS: readonly ComposerTip[] = [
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
 * the commands the surface answers, or null when none is left. The same `seq`
 * always gives the same tip, so the surface decides when a new one shows by
 * when it moves `seq` on, and its rendering stays a function of state.
 */
export function composerTip(seq: number, answers: ReadonlySet<string>): string | null {
  const cycle = tipCycle(COMPOSER_TIPS.filter((tip) => answers.has(tip.command)));
  if (cycle.length === 0) return null;
  return cycle[((seq % cycle.length) + cycle.length) % cycle.length].text;
}

/** The words in an empty composer: what to do there, the answer the planner waits for first, a change to a plan not yet run, and a tip only once a run has been merged. */
export function composerPrompt(seq: number, answers: ReadonlySet<string>, { merged, waiting, planned, whatNext }: ComposerMoment): string {
  if (waiting) return REPLY_TO_PLANNER;
  if (planned) return CHANGE_THE_PLAN;
  if (whatNext) return WHAT_NEXT;
  return (merged && composerTip(seq, answers)) || INVITATION;
}
