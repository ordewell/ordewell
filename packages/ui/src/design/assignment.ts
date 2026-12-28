/**
 * The words for a task's model and thinking effort, shared by every surface
 * that names them (the plan list's row, the task card, the graph), so one
 * assignment never reads two ways. The runner's words are in `runners.tsx`.
 */

/** An AI task with no model runs its runner's default; the label says so rather than showing nothing. */
export const DEFAULT_MODEL_LABEL = 'default model';

/** The model as the plan names it: its label, else its id. */
export function modelLabel(model: { modelId?: string; modelLabel?: string } | null | undefined): string {
  return model?.modelLabel || model?.modelId || DEFAULT_MODEL_LABEL;
}

/** The efforts whose id is no word: they are a runner's own variant ids, and most read as they are. */
const EFFORT_WORDS: ReadonlyMap<string, string> = new Map([['xhigh', 'extra high']]);

/** A thinking effort in words: "extra high" for `xhigh`. */
export function effortLabel(effort: string): string {
  return EFFORT_WORDS.get(effort) ?? effort;
}
