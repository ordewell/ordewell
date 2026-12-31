import type { GlobalRunSettings, OverrideDirection, RevertPreviewTask, Task } from '@ordewell/core';
import {
  ACT_RISK, AUTORUN_RISK, DELEGATION_RISK, limitHint, limitLine,
  dependentsNotice, dependentsOf, loopLeaveNotice, manualOverrideConfirmation, pastGateConfirmation,
  revertEffect, revertListLine, revertTaskRef,
} from '@ordewell/core/plan-utils';

/** One answer a person can give, as its button says it. */
export interface ConfirmationChoice<C extends string> {
  id: C;
  label: string;
}

/**
 * A question the view cannot ask itself. A sandboxed webview's `confirm()` is
 * inert and only the host can name what changes, so the host asks it in its
 * own dialog. The words are decided here, once: every host shows the same
 * question, and no host can soften one. Dismissing the dialog answers none of
 * the choices, which every caller reads as no.
 */
export interface ConfirmationRequest<C extends string = string> {
  kind: ConfirmationKind;
  message: string;
  detail?: string;
  /** In the order offered. */
  choices: readonly ConfirmationChoice<C>[];
}

export type ConfirmationKind =
  | 'remove_task' | 'skip_task' | 'start_past_gate' | 'manual_override' | 'revert_task'
  | 'isolation_blocked' | 'merge_all' | 'merge_past_checks' | 'merge_beside_ops' | 'discard_run'
  | 'stop_plan' | 'run_setting_risk' | 'fork_stops_run' | 'switch_stops_run' | 'switch_loses_answer' | 'discard_changes' | 'remove_attachments';

function yes<C extends string>(kind: ConfirmationKind, message: string, id: C, label: string, detail?: string): ConfirmationRequest<C> {
  return { kind, message, ...(detail !== undefined ? { detail } : {}), choices: [{ id, label }] };
}

/** `tasks` is the plan the removal would change, so the dependents and the loop it leaves are named. */
export function removeTaskConfirmation(tasks: readonly Task[], taskId: string): ConfirmationRequest<'remove'> {
  return yes('remove_task', removalPrompt(tasks, taskId), 'remove', 'Remove');
}

export function removalPrompt(tasks: readonly Task[], taskId: string): string {
  const all = flatten(tasks);
  const title = all.find((t) => t.id === taskId)?.title;
  const question = title ? `Remove "${title}"?` : 'Remove this task?';
  const notice = [dependentsNotice(dependentsOf(tasks, taskId), tasks), loopLeaveNotice(tasks, taskId)].filter(Boolean).join(' ');
  return notice ? `${question}\n\n${notice}` : question;
}

function flatten(tasks: readonly Task[]): Task[] {
  return tasks.flatMap((t) => [t, ...flatten(t.subtasks ?? [])]);
}

/** A stop that ends more than the one thing a person is looking at: a subplanner's plan, with the `below` still open under it. */
export function stopPlanConfirmation(title: string, below: number): ConfirmationRequest<'stop'> {
  const along = below === 0 ? 'Its subplanner and its running tasks stop.'
    : `Its subplanner, its running tasks and the ${below === 1 ? 'plan' : `${below} plans`} below it stop.`;
  return yes('stop_plan', `Stop the plan "${title}"?`, 'stop', 'Stop the plan', `${along} The rest of the run goes on.`);
}

/** `question` is core's `skipQuestion`: it names what goes ahead without the task. */
export function skipTaskConfirmation(question: string): ConfirmationRequest<'skip'> {
  return yes('skip_task', question, 'skip', 'Skip');
}

/** `unmerged` names the gating tasks as the person knows them, `#2 Build`. */
export function startPastGateConfirmation(unmerged: readonly string[]): ConfirmationRequest<'start'> {
  return yes('start_past_gate', pastGateConfirmation(unmerged), 'start', 'Start anyway');
}

export function overrideConfirmation(direction: OverrideDirection, label: string): ConfirmationRequest<'override'> {
  return yes('manual_override', manualOverrideConfirmation(direction, label), 'override', direction === 'complete' ? 'Mark complete' : 'Mark not done');
}

/** What a revert takes with it, newest first, from core's preview: the yes is for that list. */
export function revertConfirmation(preview: { tasks: readonly RevertPreviewTask[] }, taskId: string): ConfirmationRequest<'revert'> {
  const asked = preview.tasks.find((t) => t.taskId === taskId) ?? preview.tasks.at(-1);
  const list = preview.tasks.map(revertListLine);
  return yes(
    'revert_task',
    `Revert task ${asked ? `${revertTaskRef(asked)} ${asked.title}` : 'this task'}? ${revertEffect}`,
    'revert',
    'Revert',
    `Reverting, newest first:\n${list.join('\n')}`,
  );
}

export type IsolationBlockedChoice = 'last_commit' | 'shared_root' | 'cancel';

/** Each way on, with what it does to the user's edits. */
const BLOCKED_CHOICES: { [C in IsolationBlockedChoice]: ConfirmationChoice<C> & { does: string } } = {
  last_commit: { id: 'last_commit', label: 'Start from my last commit', does: 'your edits stay as they are, and the agents do not see them.' },
  shared_root: { id: 'shared_root', label: 'Run without isolation', does: 'the agents work in your checkout, on top of your edits.' },
  cancel: { id: 'cancel', label: 'Cancel', does: 'nothing starts, and your edits stay as they are.' },
};

/**
 * A dirty tree parked an isolated run. The first choice is the one a host
 * highlights, so it is one that cannot touch the user's edits: their last
 * commit, or, where the run cannot start there, starting nothing.
 * `fromLastCommit` is the daemon's word that it can: an older one, and a
 * repository whose edits tasks would share live, leave the other two.
 */
export function isolationBlockedConfirmation(message: string, fromLastCommit = false): ConfirmationRequest<IsolationBlockedChoice> {
  const { last_commit, shared_root, cancel } = BLOCKED_CHOICES;
  const offered = fromLastCommit ? [last_commit, shared_root, cancel] : [cancel, shared_root];
  return {
    kind: 'isolation_blocked',
    message,
    detail: offered.map(({ label, does }) => `${label}: ${does}`).join('\n'),
    choices: offered.map(({ id, label }) => ({ id, label })),
  };
}

/**
 * Merge all, mid-run or once it is over (ADR-0020). `target` and `rule` are
 * the handoff's own wording, from core's `mergeTarget` and `checkoutRule`,
 * and `interrupted` how far a run that was cut off came (`interruptedFacts`).
 */
export function mergeAllConfirmation(target: string, rule: string, midRun: boolean, trailerDisclosure?: string, interrupted?: string): ConfirmationRequest<'merge'> {
  const said = trailerDisclosure ? ` ${trailerDisclosure}` : '';
  return yes('merge_all', (midRun
    ? `Merge what the run has landed so far into ${target}.${rule} This cannot be undone from Ordewell. The run goes on: tasks waiting for Merge all start once it has merged, and later tasks land on the same branch.`
    : `Merge the isolated run into ${target}.${interrupted ? ` The run is not finished: ${interrupted}.` : ''}${rule} This cannot be undone from Ordewell. The run's worktrees and branches are then removed, unless a task still has work that has not landed.`) + said,
  'merge', 'Merge');
}

/** The seam held the merge for work no check has passed (ADR-0055 D9): `held` is its own words. */
export function mergePastChecksQuestion(held: string, target: string): ConfirmationRequest<'merge'> {
  return yes('merge_past_checks', `${held} Merge ${target} anyway?`, 'merge', 'Merge anyway');
}

/** The seam held the user's merge for ops tasks running in their checkout (ADR-0020): `held` is its own words, naming them. */
export function mergeBesideOpsQuestion(held: string, target: string): ConfirmationRequest<'merge'> {
  return yes('merge_beside_ops', `${held} Merge ${target} anyway?`, 'merge', 'Merge anyway');
}

export function discardRunConfirmation(): ConfirmationRequest<'discard'> {
  return yes('discard_run', 'Discard the whole run? Its worktrees, task branches and integration branch are removed. Tasks it completed stay completed.', 'discard', 'Discard');
}

/** The user's own uncommitted changes (ADR-0062 G3): the files shown are echoed back with the action. */
export function discardChangesConfirmation(
  files: readonly string[],
  takes: { staged: number; fresh: readonly string[] } = { staged: 0, fresh: [] },
): ConfirmationRequest<'discard'> {
  const named = (count: number) => (files.length === 1 ? files[0]! : `${count} file${count === 1 ? '' : 's'}`);
  const { staged, fresh } = takes;
  const edited = files.length - fresh.length;
  // What goes beyond the unstaged edits the person is looking at.
  const also = staged === 0 ? '' : files.length === 1 ? ' Its staged version goes too.'
    : ` ${staged} also ${staged === 1 ? 'loses its staged version' : 'lose their staged versions'}.`;
  if (fresh.length === 0) return yes('discard_changes', `Discard the changes to ${named(edited)}?${also}`, 'discard', 'Discard', files.join('\n'));
  // Git has no version of a new file to go back to: discarding it deletes it.
  const one = fresh.length === 1;
  if (edited === 0) return yes('discard_changes', `Delete ${named(fresh.length)}? ${one ? 'It is new, so it is' : 'They are new, so they are'} gone for good.`, 'discard', 'Delete', files.join('\n'));
  return yes(
    'discard_changes',
    `Discard the changes to ${named(edited)} and delete ${fresh.length} new ${one ? 'one' : 'ones'}?${also} The new ${one ? 'one is' : 'ones are'} gone for good.`,
    'discard',
    'Delete',
    files.map((file) => (fresh.includes(file) ? `${file} (new, deleted)` : file)).join('\n'),
  );
}

/**
 * What turning Act, autorun or Subplanners on asks first (ADR-0030), in the
 * order asked: a no to any keeps the whole change. `delegationTokens` is the
 * limit now, so a change to one already on asks nothing new. Whether
 * Subplanners are offered at all is the host's to read (ADR-0055 D21), not a
 * view's.
 */
export function runSettingRiskConfirmations(
  changes: Partial<GlobalRunSettings>,
  delegationTokens: number,
  delegationOffered: boolean,
): ConfirmationRequest<'accept'>[] {
  const asked: ConfirmationRequest<'accept'>[] = [];
  if (changes.supervisorLevel === 'act') {
    asked.push(yes('run_setting_risk', 'Let the supervisor act?', 'accept', 'Let it act', `It runs, stops and retries tasks, edits the plan and merges, without asking you. ${ACT_RISK}`));
  }
  if (changes.autorun === true) {
    asked.push(yes('run_setting_risk', 'Start plans without review?', 'accept', 'Turn autorun on', `Each plan starts at once. ${AUTORUN_RISK}`));
  }
  const { delegationUnlimited: unlimited = false, delegationTokens: limit = 0 } = changes;
  if (delegationOffered && delegationTokens === 0 && (unlimited || limit > 0)) {
    const chosen = unlimited ? null : limit;
    asked.push(yes('run_setting_risk', 'Turn Subplanners on?', 'accept', 'Turn Subplanners on', `${limitLine(chosen)}. ${limitHint(chosen)} ${DELEGATION_RISK}`));
  }
  return asked;
}

/**
 * What a surface with one tap between it and the setting (the phone) asks
 * besides: every other choice that lets a run go on without asking.
 */
export function lessAskingConfirmation(changes: { autonomous?: boolean; run?: Partial<GlobalRunSettings> }): ConfirmationRequest<'accept'> | null {
  if (changes.autonomous === true) {
    return yes('run_setting_risk', 'Let agents work without permission prompts?', 'accept', 'Use Full', 'Agents run in their autonomous mode, with no permission prompts. This applies to every session on the computer.');
  }
  if (changes.run?.mergeAtGatesAutomatically === true) {
    return yes('run_setting_risk', 'Merge without asking you?', 'accept', 'Merge automatically', 'Work is merged at merge gates and at the end of a run without asking. A merge cannot be undone from Ordewell.');
  }
  return null;
}

/** Loading a fork replaces the plan and stops the run, which the user would otherwise learn only after the fact. */
export function forkStopsRunConfirmation(): ConfirmationRequest<'fork'> {
  return yes('fork_stops_run', 'A run is executing. Switching to the fork stops it; the original session is kept as it is.', 'fork', 'Fork and stop the run');
}

/** Opening another saved session stops the run of the one left. `answering`: its planner is at a reply too, which goes with it. */
export function switchStopsRunConfirmation(answering = false): ConfirmationRequest<'switch'> {
  return yes(
    'switch_stops_run',
    'A run is executing. Switching to another session stops it; this session is kept as it is.',
    'switch',
    'Switch and stop the run',
    answering ? 'The planner is still answering, and that answer is lost.' : undefined,
  );
}

/** The same with no run: the message the planner is answering stays in the session left, the reply does not. */
export function switchLosesAnswerConfirmation(): ConfirmationRequest<'switch'> {
  return yes('switch_loses_answer', 'The planner is still answering. Switching to another session loses that answer; this session is kept as it is.', 'switch', 'Switch and stop the planner');
}

/** Remove attachments deletes files nothing else keeps: the planner's own context may still hold what it read. */
export function removeAttachmentsConfirmation(): ConfirmationRequest<'remove'> {
  return yes(
    'remove_attachments',
    'Remove every file this session\'s messages were sent with?',
    'remove',
    'Remove attachments',
    'The images and PDFs are deleted. Each message keeps the name of what it was sent with.',
  );
}
