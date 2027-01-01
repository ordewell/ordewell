import type { Escalation, EscalationOption, EscalationOptionId, EscalationRun } from './escalations';
import { isInterruptedWait } from '../models/cutReasons';
import { integrationBranchFor } from './isolationRecord';
import { branchWords } from './mergeResultNotice';
import { reposWithWork } from './mergeWording';
import { andList } from './modeRefusal';
import { excludesWords, type HeldByExclusion } from './effectAllowlist';
import { textHead } from '../utils/textCut';

/**
 * An escalation said in plain words for someone new to Ordewell (#505), and no
 * more of them than a person needs to act: why it stopped in one line, which
 * option is advised, what each one does and whether the run goes on by itself,
 * each in one short sentence. A surface shows the first two and keeps the rest
 * one click away. Wording only: it changes no option and no act.
 */
export interface EscalationGuide {
  /** What happened, in one line. */
  why: string;
  /** `why` stands for the reason at rest. Absent from an older daemon's guide, whose `why` was read after it. */
  brief?: true;
  /** The offered option Ordewell recommends and why, or `null` and why none is better than another. */
  recommended: { option: EscalationOptionId | null; reason: string };
  /** What each offered option does, by its id: one line each. */
  effects: Partial<Record<EscalationOptionId, string>>;
  /** Whether the run carries on by itself once this is answered, and that said in words. */
  afterwards: { byItself: boolean; text: string };
}

/** What the guide reads beyond the escalation itself, gathered by `escalations` from what it already holds. */
export interface GuideFacts {
  run: EscalationRun;
  /** The task's place, as `#2`, so a sentence can name it. */
  ref?: string;
  /** A manual task, the user's own to do. */
  byHand?: boolean;
  /** A script or ops task, which another run of may repeat an effect outside its worktree. */
  repeatsEffect?: boolean;
  /** A delegated task, whose child plan a fresh attempt discards (ADR-0055 D15). */
  delegated?: boolean;
  /** The refs of the tasks that depend on it. */
  dependents: readonly string[];
  /** Those of `dependents` that also wait on another task not finished yet, so finishing or skipping this one does not start them. */
  heldElsewhere?: readonly string[];
  /** How many tasks not started wait on it, however far behind it. */
  waiting: number;
  /** The refs of what holds any start of it, a merge gate's unmerged work included. */
  waitsOn: readonly string[];
  /** The ref of the task out to resolve its conflict. */
  resolver?: string;
  /** A loop or a delegated task's check carried on starts this task with no scheduler. */
  carried: boolean;
  /** Why a task not started waits for your Start: added since you ran the plan, or carried on by its loop or by the delegated task it follows. */
  startHeld?: StartHeld;
  /** What of your exclusions holds its script, which outranks every other reason to say. */
  exclusion?: HeldByExclusion;
}

/** `script` for one no exclusion holds now: whether it was added late, or a rule since dropped held it, is kept nowhere. */
export type StartHeld = { by: 'script' } | { by: 'added' } | { by: 'loop' } | { by: 'delegated'; delegated: string };

type Recommendation = EscalationGuide['recommended'];

/** Why the user's exclusions hold a script, in the approval card's words where a rule names something in it. */
export function exclusionWords({ rule }: HeldByExclusion): string {
  return rule === undefined ? 'Ordewell cannot tell whether your planner allowlist excludes what it runs.' : `Your planner allowlist ${excludesWords(rule)}.`;
}

export function escalationGuide(escalation: Omit<Escalation, 'guide'>, facts: GuideFacts): EscalationGuide {
  return {
    why: whyOf(escalation, facts),
    brief: true,
    recommended: recommend(escalation, facts),
    effects: Object.fromEntries(escalation.options.map((option) => [option.id, effectOf(option, escalation, facts)])),
    afterwards: afterwards(escalation, facts),
  };
}

const offers = (escalation: Omit<Escalation, 'guide'>, id: EscalationOptionId): boolean => escalation.options.some((o) => o.id === id);

/** `#2 has` or `#2 and #3 have`. */
function finished(refs: readonly string[]): string {
  return `${andList(refs)} ${refs.length === 1 ? 'has' : 'have'} finished`;
}

/** The branch Merge all lands on: yours, by name where the run noted it, or for a child plan its delegated task's. */
function mergeTarget(run: EscalationRun): string {
  if (run.inChildPlan) return branchWords(true);
  const withWork = run.merge ? reposWithWork(run.merge) : [];
  const repos = (run.merge?.repos ?? []).filter((r) => r.baseBranch && withWork.includes(r.path));
  const names = [...new Set(repos.map((r) => r.baseBranch))];
  if (names.length === 0) return 'the branch you have checked out';
  if (repos.length === 1 || names.length === 1) return `your branch ${names[0]}`;
  return `your branches ${andList(repos.map((r) => `${r.baseBranch} in ${r.path === '.' ? 'the workspace' : r.path}`))}`;
}

/**
 * A task waiting for your Start that a merge gate holds too: listed only where
 * the gate merges by itself, and with nothing but that gate in front of it, so
 * Start approves it and it starts once that work merges.
 */
function startsAtGate(escalation: Omit<Escalation, 'guide'>, facts: GuideFacts): boolean {
  return escalation.kind === 'unapproved' && facts.waitsOn.length > 0;
}

/** Where the run's tasks land before Merge all, by name where it is known. */
function integration(run: EscalationRun): string {
  const name = run.merge?.repos[0]?.integrationBranch ?? (run.id ? integrationBranchFor(run.id) : undefined);
  return name ? `the run's integration branch ${name}` : "the run's integration branch";
}

const tasksWord = (count: number): string => `${count} task${count === 1 ? '' : 's'}`;

/** The most of one sentence of a runner's own words a card shows at rest. */
const SENTENCE_CHARS = 140;

/** How a reason opens: what comes after is output and where the output is, which the details hold whole. */
function opening(reason: string, sentences = 1): string {
  const [paragraph = ''] = reason.trim().split(/\n/);
  const end = [...paragraph.matchAll(/[.!?](?=\s|$)/g)][sentences - 1];
  const text = end ? paragraph.slice(0, end.index + 1) : paragraph;
  const most = SENTENCE_CHARS * sentences;
  return text.length > most ? `${textHead(text, most).trimEnd()}…` : text;
}

/** A runner's words need not end in a full stop, which a sentence after them needs. */
const closed = (text: string, after: string): string => (after && !/[.!?…]$/.test(text) ? `${text}.${after}` : `${text}${after}`);

/** The user's exclusions, said after what else holds a script. */
const heldToo = ({ exclusion }: GuideFacts): string => (exclusion ? ` ${exclusionWords(exclusion)}` : '');

function whyOf(escalation: Omit<Escalation, 'guide'>, facts: GuideFacts): string {
  // Others wait only where some do, and nothing starts it again only where something holds it.
  const others = facts.waiting > 0 ? ` ${tasksWord(facts.waiting)} ${facts.waiting === 1 ? 'waits' : 'wait'} on it.` : '';
  const stopped = `${others}${facts.waitsOn.length > 0 ? ` It cannot start again before ${finished(facts.waitsOn)}.` : ''}`;
  switch (escalation.kind) {
    case 'approval':
      return 'Its runner asks for your permission.';
    case 'checkpoint':
      if (escalation.atLimit) return `It reached the token limit you set for one subplanner. Its work is saved.${others}`;
      return offers(escalation, 'approve') ? 'It asks you a question.' : `It stopped at a checkpoint, and its runner is gone.${stopped}`;
    case 'input':
      if (offers(escalation, 'reply')) return 'It waits for your reply.';
      if (offers(escalation, 'resume')) return `It stopped on an error outside the task, such as its provider or a login.${others}`;
      return closed(opening(escalation.reason), stopped);
    case 'conflict':
      return offers(escalation, 'start-resolver')
        ? `Its work clashes with work that landed before it, and nothing is starting ${facts.resolver ?? 'the task'} that settles it.${others}`
        : closed(opening(escalation.reason), stopped);
    case 'landing-failed':
      // The second says what to do before it can land.
      return closed(opening(escalation.reason, 2), stopped);
    case 'files-changed':
      return `It changed files it was not asked to touch.${stopped}`;
    case 'usage-limit':
    case 'failed':
    case 'out-of-rounds':
      return closed(opening(escalation.reason), stopped);
    case 'merge-gate':
      return `It needs the work of ${andList(facts.waitsOn)}, not yet in ${mergeTarget(facts.run)}.${heldToo(facts)}`;
    case 'unapproved':
      if (facts.exclusion) return exclusionWords(facts.exclusion);
      return facts.startHeld && facts.startHeld.by !== 'added' ? 'It is ready, and waits for you to start it.' : 'It was added after you ran the plan.';
    case 'on-hold':
      if (facts.byHand) return `This task is yours to do.${others}`;
      return facts.exclusion ? closed(opening(escalation.reason.split('\n')[0]), heldToo(facts)) : opening(escalation.reason);
    case 'no-prompt':
      return closed(opening(escalation.reason), others);
    case 'by-hand':
      return `This task is yours to do.${others}`;
    case 'merge-all':
      return `The work of ${tasksWord(facts.run.merge?.landed.length ?? 0)} is not in ${mergeTarget(facts.run)} yet.`;
    case 'blocked-run':
      return 'You have uncommitted changes, so the run did not start.';
    case 'planner':
      return 'Reply to the planner in the chat.';
  }
}

function recommend(escalation: Omit<Escalation, 'guide'>, facts: GuideFacts): Recommendation {
  const pick = (option: EscalationOptionId, reason: string): Recommendation | null => (offers(escalation, option) ? { option, reason } : null);
  const none = (reason: string): Recommendation => ({ option: null, reason });
  const held = (): Recommendation => none(facts.waitsOn.length > 0
    ? `Nothing can start it again before ${finished(facts.waitsOn)}.`
    : 'Skip it only if you no longer need its work.');
  const startAgain = (): Recommendation =>
    pick('continue', 'It keeps what it already did.') ?? pick('retry', 'Its runner is gone, so it starts over.') ?? held();
  switch (escalation.kind) {
    case 'approval':
      return none('Only you can tell whether it is safe.');
    case 'checkpoint':
      if (escalation.atLimit) return none('Only you can say whether it is worth more.');
      return offers(escalation, 'approve') ? none('Only you can judge the answer.') : startAgain();
    case 'input':
      return pick('reply', 'It cannot go on without your answer.') ?? pick('resume', 'It picks up where it stopped.') ?? startAgain();
    case 'usage-limit':
      return pick('resume', 'It picks up where it stopped, once the limit allows.') ?? startAgain();
    case 'conflict':
      return pick('start-resolver', 'It settles the clash.')
        ?? pick('resolve-conflict', "It keeps this task's work.")
        ?? pick('retry', 'It starts from what has landed, so it may not clash again.')
        ?? held();
    case 'landing-failed':
      return pick('land', 'Its work is kept, so nothing has to run again.')
        ?? pick('retry', 'The work it wrote is gone, so only a fresh attempt brings it back.')
        ?? held();
    case 'files-changed':
      return pick('move-change', 'It keeps the change, as a task of its own.') ?? none('Only you know whether that change should stay.');
    case 'failed':
      if (facts.byHand) return none('Mark it complete only once you have done it yourself.');
      if (isInterruptedWait(escalation)) {
        if (facts.repeatsEffect) return none('Only you can tell whether it is safe.');
        return facts.delegated && offers(escalation, 'retry') && !offers(escalation, 'continue') ? none('Starting it over gives up what its subplanner did.') : startAgain();
      }
      // A retry alone is no advice: what failed usually fails again unchanged.
      return pick('switch-mode', 'Its runner cannot start in the mode asked.')
        ?? pick('run', 'Its fix has landed, so its next round can run.')
        ?? (offers(escalation, 'retry') ? none('Read why it failed first, since the same attempt may fail the same way.') : held());
    case 'out-of-rounds':
      return none('Read its last round first, since another try may fail the same way.');
    case 'merge-gate':
      return pick('merge-all', 'It brings in the work this task needs.') ?? held();
    case 'unapproved':
      if (facts.exclusion) return none('Only you can tell whether it is safe.');
      return pick('run', 'It waits only for your say.') ?? held();
    case 'on-hold':
      if (facts.byHand) return none('Mark it complete only once you have done it yourself.');
      if (facts.exclusion) return none('Only you can tell whether it is safe.');
      return pick('retry', 'It starts in its usual order, after what it depends on.')
        ?? none(`Wait for ${andList(facts.waitsOn) || 'what it depends on'} to finish if you can.`);
    case 'no-prompt':
      return pick('skip', 'There is nothing to run, so no work is lost.') ?? held();
    case 'by-hand':
      return none('Mark it complete only once you have done it yourself.');
    case 'merge-all':
      return pick('merge-all', 'Look over the changes first.') ?? none('Nothing can be merged now.');
    case 'blocked-run':
      return pick('from-last-commit', 'Your edits stay as they are.') ?? none('Commit or stash your changes, then run the plan again.');
    case 'planner':
      return none('There is no button for this.');
  }
}

function effectOf(option: EscalationOption, escalation: Omit<Escalation, 'guide'>, facts: GuideFacts): string {
  const goesOn = carriesOn(escalation, facts);
  switch (option.id) {
    case 'allow': return 'Lets its runner do this once.';
    case 'allow-for-task': return 'Lets its runner do this for the rest of the task, without asking again.';
    case 'deny': return 'Refuses it, and the task goes on without it.';
    case 'approve':
      if (escalation.atLimit) return 'Gives it the same amount again. It asks you again if it uses that up too.';
      return 'Answers yes, and the task goes on.';
    case 'reject':
      if (escalation.atLimit) return 'It starts nothing more, and reports what is done.';
      return 'Answers no, and the task goes on, following your reason.';
    case 'reply': return 'Sends your message, and the task goes on.';
    case 'resume': return 'Goes on where it stopped.';
    case 'continue': return 'Goes on from what it already did, with your message.';
    case 'land': return `Lands its kept work on ${integration(facts.run)}, without running it again.`;
    case 'retry': return 'Starts over, on top of the work that has landed so far.';
    case 'run':
      if (startsAtGate(escalation, facts)) return `Starts it once the work of ${andList(facts.waitsOn)} is merged into ${mergeTarget(facts.run)}.`;
      return escalation.kind === 'unapproved' ? 'Starts it now.' : 'Runs its next round now, on the fix that landed.';
    case 'force-start':
      if (escalation.kind === 'merge-gate') return `Starts it now, without the work of ${andList(facts.waitsOn)} in ${mergeTarget(facts.run)}.`;
      return facts.waitsOn.length > 0 ? `Starts it now, without waiting for ${andList(facts.waitsOn)}.` : 'Starts it now, past what holds it.';
    case 'skip': {
      const ahead = goesOn ? freed(facts) : facts.dependents;
      const rest = ahead.length === 0 ? '' : goesOn ? `, and ${andList(ahead)} ${ahead.length === 1 ? 'goes' : 'go'} ahead without it` : `, and ${andList(ahead)} can go ahead without it`;
      return `Sets it aside: nothing it did lands${rest}.`;
    }
    case 'complete': {
      const done = facts.byHand ? 'Records it as done' : 'Records it as done, though its runner did not finish it';
      if (!goesOn) return `${done}${facts.dependents.length > 0 ? `, so ${andList(facts.dependents)} can start once you run the plan` : ''}.`;
      const free = freed(facts);
      return `${done}${free.length > 0 ? `, which starts ${andList(free)}` : ''}.`;
    }
    case 'merge-all': return `Merges the run's work into ${mergeTarget(facts.run)}: all of it, or none.`;
    case 'resolve-conflict': return 'Adds a task that settles the clash, so this work can land.';
    case 'start-resolver': return `Starts ${facts.resolver ?? 'the resolver task'}, which settles the clash.`;
    case 'from-last-commit': return 'Your edits stay as they are, and the agents do not see them.';
    case 'run-without-isolation': return 'Runs every task in your checkout, on top of your uncommitted changes.';
    case 'switch-mode': return `Changes its mode${option.label.includes(' for all ') ? ', and that of the tasks on hold with it,' : ''} to one its runner can start in, then starts over.`;
    case 'move-change': return 'Moves the change into a task of its own, then retries this one after it.';
  }
}

/** The dependents this task alone holds: one that waits on another unfinished task too does not start with it. */
function freed(facts: GuideFacts): readonly string[] {
  return facts.dependents.filter((ref) => !facts.heldElsewhere?.includes(ref));
}

/** A task's wait goes on with the run's scheduler, or a carried loop's, once it clears. */
function carriesOn(escalation: Omit<Escalation, 'guide'>, facts: GuideFacts): boolean {
  switch (escalation.kind) {
    case 'blocked-run': return true;
    case 'planner':
    case 'merge-all': return false;
    default: return facts.run.open || facts.carried;
  }
}

function afterwards(escalation: Omit<Escalation, 'guide'>, facts: GuideFacts): EscalationGuide['afterwards'] {
  const byItself = carriesOn(escalation, facts);
  switch (escalation.kind) {
    case 'blocked-run': return { byItself, text: 'The run then starts by itself.' };
    case 'planner': return { byItself, text: 'Nothing moves until you reply.' };
    case 'merge-all': return { byItself, text: 'Merging starts nothing new.' };
    default: break;
  }
  const into = branchWords(facts.run.inChildPlan);
  if (!byItself) return { byItself, text: `Nothing else starts until you run the plan${facts.run.autoMerges ? `, though finished work still merges into ${into} by itself` : ''}.` };
  if (facts.run.autoMerges) return { byItself, text: `The run then carries on, and merges into ${into}, by itself.` };
  return { byItself, text: `The run then carries on by itself${facts.run.mergesAtClose ? `, and merges into ${into} when it ends` : ''}.` };
}
