/**
 * The fixed advice a wake-up digest carries beside its events. Each digest says
 * it whole, as it is saved and shown; a planner context that holds one already
 * is sent its short reference in its place (ADR-0057 R5).
 */

/**
 * What a supervisor can do about a task running long, said once a wake
 * (ADR-0018 W1): the wake text carries it, so the planner's system prompt does
 * not grow by it. Its level's brief says whether it acts or suggests. A task
 * stuck on a value its brief does not need, or its workspace does not explain,
 * searches on until told to stop: two in a recorded run ran 40 minutes where
 * the rest took 6, and finished within minutes of being told.
 */
export const RUNNING_LONG_ADVICE = "Running long is advice, never a verdict: read the task's output with task_output; if its brief's done criterion holds, or it is stuck on what that criterion does not need or the workspace cannot tell it, message_task it to commit what works, call task_complete and list the rest; if the brief is too large, stop_task it and split it; otherwise let it go on.";

/**
 * What a supervisor does about a blocker reported in landed work, said once a
 * wake as {@link RUNNING_LONG_ADVICE} is: one fix, whoever reported it, written
 * by the supervisor, since a report's words are never another task's brief
 * (ADR-0057 R3), and started ahead of the tasks still waiting for a slot. Its
 * level's brief says whether it acts or suggests.
 */
export const LANDED_BLOCKER_ADVICE = 'A blocker reported in landed work is fixed once, by one task, never once per report: read a report with task_output; if it holds, make one edit_plan call that adds a fix task depending on the task whose work it is, citing the reports by reference (as #5/F2), makes the closing check depend on the fix too, and reorders the fix ahead of every task not yet started, so it takes the next free slot. Add none if a task in the plan already fixes it. Do not retry, stop or message the tasks that reported it: they go on.';

/** Each advice by the line a context that holds it is sent instead. */
const REFERENCES: ReadonlyMap<string, string> = new Map([
  [RUNNING_LONG_ADVICE, 'Running long is advice, never a verdict: handle it as said above.'],
  [LANDED_BLOCKER_ADVICE, 'A blocker in landed work is fixed once, by one task: as said above.'],
]);

/**
 * The digests as a context is sent them, in order: each advice whole where the
 * context does not hold it, and its short reference after. `held` names the
 * advice the context holds whole already; `whole`, what it holds with these.
 */
export function adviceOnce(digests: readonly string[], held: ReadonlySet<string> = new Set()): { digests: string[]; whole: ReadonlySet<string> } {
  const whole = new Set(held);
  const said = digests.map((digest) => digest.split('\n').map((line) => {
    const reference = REFERENCES.get(line);
    if (reference === undefined) return line;
    if (whole.has(line)) return reference;
    whole.add(line);
    return line;
  }).join('\n'));
  return { digests: said, whole };
}
