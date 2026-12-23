import type { Escalation, EscalationOption, EscalationOptionId, EscalationRun } from './escalations';
import { integrationBranchFor } from './isolationRecord';
import { branchWords } from './mergeResultNotice';
import { andList } from './modeRefusal';
import { limitWords } from '../taskRow/status';

/**
 * An escalation said in plain words for someone new to Ordewell (#505): why it
 * stopped, what Ordewell recommends, what each offered option does, and
 * whether the run goes on by itself afterwards. Wording only: it changes no
 * option and no act, and a surface may leave it out.
 */
export interface EscalationGuide {
  /** Why it stopped and what it waits for. */
  why: string;
  /** The offered option Ordewell recommends and why, or `null` and why none is safe to recommend. */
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
  /** The refs of the tasks that depend on it. */
  dependents: readonly string[];
  /** Those of `dependents` that also wait on another task not finished yet, so finishing or skipping this one does not start them. */
  heldElsewhere?: readonly string[];
  /** The refs of what holds any start of it, a merge gate's unmerged work included. */
  waitsOn: readonly string[];
  /** The ref of the task out to resolve its conflict. */
  resolver?: string;
  /** A loop or a delegated task's check carried on starts this task with no scheduler. */
  carried: boolean;
  /** Why a task not started waits for your Start: added since you ran the plan, or carried on by its loop or by the delegated task it follows. */
  startHeld?: StartHeld;
  /** The one model whose usage limit paused it, when the limit is not its runner's account's (#402). */
  limitedModel?: string;
  /** What has to be fixed before its kept work can land: what git refused, or repos it wrote and did not declare. Absent when landing it again is all it takes. */
  landingNeeds?: 'git' | 'undeclared-writes';
}

export type StartHeld = { by: 'added' } | { by: 'loop' } | { by: 'delegated'; delegated: string };

type Recommendation = EscalationGuide['recommended'];

export function escalationGuide(escalation: Omit<Escalation, 'guide'>, facts: GuideFacts): EscalationGuide {
  return {
    why: whyOf(escalation, facts),
    recommended: recommend(escalation, facts),
    effects: Object.fromEntries(escalation.options.map((option) => [option.id, effectOf(option, escalation, facts)])),
    afterwards: afterwards(escalation, facts),
  };
}

const offers = (escalation: Omit<Escalation, 'guide'>, id: EscalationOptionId): boolean => escalation.options.some((o) => o.id === id);

function named(escalation: Omit<Escalation, 'guide'>, facts: GuideFacts): string {
  const title = escalation.task ? `"${escalation.task.title}"` : 'This task';
  return facts.ref ? `${facts.ref} ${title}` : title;
}

/** `#2 has` or `#2 and #3 have`. */
function finished(refs: readonly string[]): string {
  return `${andList(refs)} ${refs.length === 1 ? 'has' : 'have'} finished`;
}

/** The branch Merge all lands on: yours, by name where the run noted it, or for a child plan its delegated task's. */
function mergeTarget(run: EscalationRun): string {
  if (run.inChildPlan) return branchWords(true);
  const repos = (run.merge?.repos ?? []).filter((r) => r.baseBranch);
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

function whyOf(escalation: Omit<Escalation, 'guide'>, facts: GuideFacts): string {
  const who = named(escalation, facts);
  const held = facts.waitsOn.length > 0 ? ` Nothing can start it again before ${finished(facts.waitsOn)}.` : '';
  const ended = `${held} It waits for you to start it again or set it aside.`;
  switch (escalation.kind) {
    case 'approval':
      return `${who} is paused: its runner wants to do something that needs your permission first. It waits for you to allow or deny it.`;
    case 'checkpoint':
      return offers(escalation, 'approve')
        ? `${who} reached a checkpoint and asks you a question before it goes on. It waits for your answer.`
        : `${who} stopped at a checkpoint, and its runner is gone, so nothing can hear an answer now.${ended}`;
    case 'input':
      if (offers(escalation, 'reply')) return `${who} needs something from you before it can go on. It waits for your reply.`;
      if (offers(escalation, 'resume')) return `${who} stopped on an error outside the task, such as its provider, the network or a login. It waits for you to resume it.`;
      return `${who} stopped before it finished, and its runner is not there to go on.${ended}`;
    case 'conflict':
      return offers(escalation, 'start-resolver')
        ? `${who} finished, but its work clashes with work that landed before it. ${facts.resolver ?? 'A task'} was added to settle that, and nothing is starting it. It waits for you to start it.`
        : `${who} finished, but its work clashes with work that landed before it on ${integration(facts.run)}, so it could not land.${held} It waits for you to settle the clash or set it aside.`;
    case 'landing-failed':
      return `${who} passed, but its work did not land on ${integration(facts.run)}.${held} It waits for you to land it again or set it aside.`;
    case 'files-changed':
      return `${who} changed files it was not asked to touch, so Ordewell stopped it.${held} It waits for you to decide what happens to that change.`;
    case 'usage-limit':
      return `${who} hit ${limitWords(facts, "its runner's usage limit")}, and no resume is scheduled.${held} It waits for you to go on, once the limit allows.`;
    case 'failed':
      return `${who} did not pass, so the tasks that need it cannot start.${facts.byHand ? ' It waits for you to do it and mark it complete, or set it aside.' : ended}`;
    case 'out-of-rounds':
      return `${who} is a loop that used all its rounds without passing.${ended}`;
    case 'merge-gate':
      return `${who} cannot start yet: it needs the work of ${andList(facts.waitsOn)} in ${mergeTarget(facts.run)}, and that work is still on ${integration(facts.run)}. It waits for Merge all.`;
    case 'unapproved': {
      const held = facts.startHeld ?? { by: 'added' };
      const because = held.by === 'added' ? 'it came after you ran the plan'
        : held.by === 'loop' ? 'its loop is carried on with no run scheduling it'
          : `${held.delegated}, the delegated task it follows, has ended with no run scheduling it`;
      if (startsAtGate(escalation, facts)) return `${who} waits for your say, as ${because}, and it needs the work of ${andList(facts.waitsOn)} in ${mergeTarget(facts.run)} first. It waits for you to start it.`;
      return held.by === 'added'
        ? `${who} is ready, but ${because}, so Ordewell does not start it without your say. It waits for you to start it.`
        : `${who} is ready${held.by === 'loop' ? ', and' : ':'} ${because}, so Ordewell does not start it without your say. It waits for you to start it.`;
    }
    case 'on-hold':
      if (facts.byHand) return byHandWhy(who);
      return facts.waitsOn.length > 0
        ? `${who} is on hold, and it depends on ${andList(facts.waitsOn)}. It waits for you to start it.`
        : `${who} is on hold, so nothing starts it. It waits for you to start it again.`;
    case 'no-prompt':
      return `${who} has nothing to run: it has no prompt or script. It waits for you to skip it, or to give it one in the plan.`;
    case 'by-hand':
      return byHandWhy(who);
    case 'merge-all':
      return `The run's work has landed on ${integration(facts.run)}, not yet in ${mergeTarget(facts.run)}. It waits for you to merge it.`;
    case 'blocked-run':
      return 'The run could not start: tracked files have changes that are not committed, and each task works in its own copy of the repository. It waits for you to choose what happens to those changes.';
    case 'planner':
      return 'The planner answered the latest run update with a question. It waits for your reply.';
  }
}

function byHandWhy(who: string): string {
  return `${who} is a manual task: Ordewell cannot do it for you. It waits for you to do it and mark it complete.`;
}

function recommend(escalation: Omit<Escalation, 'guide'>, facts: GuideFacts): Recommendation {
  const pick = (option: EscalationOptionId, reason: string): Recommendation | null => (offers(escalation, option) ? { option, reason } : null);
  const none = (reason: string): Recommendation => ({ option: null, reason });
  const held = (): Recommendation => none(facts.waitsOn.length > 0
    ? `Nothing can start it again before ${finished(facts.waitsOn)}. Skip it or mark it complete only if you no longer need its work.`
    : 'Skip it or mark it complete only if you no longer need its work.');
  const startAgain = (): Recommendation =>
    pick('continue', 'It keeps what it already did.') ?? pick('retry', 'Its runner is gone, so a fresh attempt starts it over.') ?? held();
  switch (escalation.kind) {
    case 'approval':
      return none('Only you can tell whether what its runner asks is safe to do.');
    case 'checkpoint':
      return offers(escalation, 'approve') ? none('Only you can judge the answer to its question.') : startAgain();
    case 'input':
      return pick('reply', 'It cannot go on without your answer.')
        ?? pick('resume', 'The error was outside the task, so the same attempt can pick up where it stopped.')
        ?? startAgain();
    case 'usage-limit':
      return pick('resume', 'It picks up where it stopped, once the limit allows.') ?? startAgain();
    case 'conflict':
      return pick('start-resolver', 'That task is there to settle the clash.')
        ?? pick('resolve-conflict', "A resolver task settles the clash and keeps this task's work.")
        ?? pick('retry', 'A fresh attempt starts from what has landed, so it may not clash again.')
        ?? held();
    case 'landing-failed':
      return pick('land', facts.landingNeeds
        ? `Its work passed and is kept, so once you have ${facts.landingNeeds === 'git' ? 'fixed what git said' : 'added what it wrote to its repos'}, landing it needs nothing to run again.`
        : 'Its work passed and is kept, so nothing has to run again.')
        ?? pick('retry', 'The work it wrote is gone, so only a fresh attempt brings it back.')
        ?? held();
    case 'files-changed':
      return pick('move-change', 'The change is kept as a task of its own, so this one can run as briefed.')
        ?? none('Only you know whether that change should stay: look at it first.');
    case 'failed':
      if (facts.byHand) return none('Mark it complete only once you have done it yourself.');
      return pick('switch-mode', 'Its runner cannot start in the mode asked, and this is a mode it can start in.')
        ?? pick('run', 'Its fix has landed, so its next round can run.')
        ?? pick('retry', 'A fresh attempt is the usual next step, once you have read why it failed.')
        ?? held();
    case 'out-of-rounds':
      return none('It used all its rounds, so another try may fail the same way: read its last round first.');
    case 'merge-gate':
      return pick('merge-all', 'It brings in the work this task needs, and then the task can start.') ?? held();
    case 'unapproved':
      if (startsAtGate(escalation, facts)) return pick('run', 'It is part of the plan now, and automatic merging brings in the work it needs before it starts.') ?? held();
      if (facts.startHeld && facts.startHeld.by !== 'added') return pick('run', 'Nothing else holds it, so it waits only for your say.') ?? held();
      return pick('run', 'It is part of the plan now and waits only for your say.') ?? held();
    case 'on-hold':
      if (facts.byHand) return none('Mark it complete only once you have done it yourself.');
      return pick('retry', 'It starts again in its usual order, after what it depends on.')
        ?? none(`Force start goes ahead without ${andList(facts.waitsOn) || 'what it depends on'}: wait for that to finish if you can.`);
    case 'no-prompt':
      return pick('skip', 'There is nothing to run, so skipping it loses no work.') ?? held();
    case 'by-hand':
      return none('Mark it complete only once you have done it yourself.');
    case 'merge-all':
      return pick('merge-all', `It brings the run's work into ${branchWords(facts.run.inChildPlan)}. Look over the changes first.`) ?? none('Nothing can be merged now.');
    case 'blocked-run':
      return pick('stash', 'Your changes are kept in a stash, and each task still works in its own copy.') ?? none('Choose what happens to your changes.');
    case 'planner':
      return none('There is no button for this: reply to the planner in the chat.');
  }
}

function effectOf(option: EscalationOption, escalation: Omit<Escalation, 'guide'>, facts: GuideFacts): string {
  const goesOn = carriesOn(escalation, facts);
  switch (option.id) {
    case 'allow': return 'Lets its runner do this once, and the task goes on.';
    case 'allow-for-task': return 'Lets its runner do this, and the same again, for the rest of this task without asking.';
    case 'deny': return 'Refuses it, and the task goes on without it. A note tells the runner why.';
    case 'approve': return 'Answers yes, and the task goes on from its checkpoint.';
    case 'reject': return 'Answers no, and the task goes on in the same session, following your reason.';
    case 'reply': return 'Sends your message to its runner, and the task goes on from there.';
    case 'resume': return 'Goes on with the same attempt, where it stopped, with your note if you add one.';
    case 'continue': return 'Starts it again in its saved session with your message, so it keeps what it already did.';
    case 'land': return `Lands its kept work on ${integration(facts.run)}, without running it again.`;
    case 'retry': return 'Starts a fresh attempt from the beginning, on top of the work that has landed so far.';
    case 'run':
      if (startsAtGate(escalation, facts)) return `Approves it: it waits at its merge gate, and starts once automatic merging brings the work of ${andList(facts.waitsOn)} into ${mergeTarget(facts.run)}.`;
      return escalation.kind === 'unapproved' ? 'Starts this task now.' : 'Runs its next round now, on the fix that landed.';
    case 'force-start':
      if (escalation.kind === 'merge-gate') return `Starts it now, without the work of ${andList(facts.waitsOn)} in ${mergeTarget(facts.run)}.`;
      return facts.waitsOn.length > 0 ? `Starts it now, without waiting for ${andList(facts.waitsOn)}.` : 'Starts it now, past what holds it.';
    case 'skip': {
      const aside = 'Sets it aside unfinished, and nothing it did lands.';
      if (facts.dependents.length === 0) return `${aside} No task waits on it.`;
      if (!goesOn) return `${aside} ${andList(facts.dependents)} then can go ahead without its work.`;
      const { free, held } = freed(facts);
      return `${aside}${free.length > 0 ? ` ${andList(free)} then ${free.length === 1 ? 'goes' : 'go'} ahead without its work.` : ''}${held}`;
    }
    case 'complete': {
      const done = facts.byHand ? 'Records it as done' : 'Records it as done by hand, though its runner did not finish it';
      if (facts.dependents.length === 0) return `${done}.`;
      if (!goesOn) return `${done}, so ${andList(facts.dependents)}, waiting on it, can start once you run the plan.`;
      const { free, held } = freed(facts);
      return `${done}${free.length > 0 ? `, which starts ${andList(free)}, waiting on it` : ''}.${held}`;
    }
    case 'merge-all': return `Lands the run's work on ${mergeTarget(facts.run)}, not on ${integration(facts.run)}: all of it, or nothing if any part cannot merge.`;
    case 'resolve-conflict': return "Adds a resolver task to the plan that settles the clash, so this task's work can land.";
    case 'start-resolver': return `Starts ${facts.resolver ?? 'the resolver task'}, which was added to settle the clash.`;
    case 'stash': return 'Puts your uncommitted changes in a git stash, then starts the run with each task in its own copy. Your changes wait in the stash until you get them back.';
    case 'run-without-isolation': return 'Starts the run with every task working right in your checkout, beside your uncommitted changes, instead of each in its own copy.';
    case 'switch-mode': return `Changes its mode in the plan to one its runner can start in${option.label.includes(' for all ') ? ', and the same for the tasks on hold with it,' : ''} then starts a fresh attempt.`;
    case 'move-change': return 'Adds a change task holding the change it made, makes this task depend on it, and retries this task after it.';
  }
}

/** The dependents this task alone holds, and a sentence naming those another unfinished task holds too. */
function freed(facts: GuideFacts): { free: readonly string[]; held: string } {
  const elsewhere = facts.heldElsewhere ?? [];
  const free = facts.dependents.filter((ref) => !elsewhere.includes(ref));
  const held = facts.dependents.filter((ref) => elsewhere.includes(ref));
  return {
    free,
    held: held.length > 0 ? ` ${andList(held)}, waiting on it, also ${held.length === 1 ? 'waits' : 'wait'} on other unfinished tasks.` : '',
  };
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
    case 'blocked-run': return { byItself, text: 'Once you choose, the run starts by itself.' };
    case 'planner': return { byItself, text: 'Nothing moves until you reply. The planner then decides what comes next.' };
    case 'merge-all': return { byItself, text: `Merging starts nothing new: once it is done, the run's work is in ${branchWords(facts.run.inChildPlan)}.` };
    default: break;
  }
  const into = branchWords(facts.run.inChildPlan);
  const merges = facts.run.autoMerges
    ? ` Ordewell merges each approved task's work into ${into} by itself.`
    : facts.run.mergesAtClose ? ` When the run ends, it merges what landed into ${into} by itself.` : '';
  return byItself
    ? { byItself, text: `Once you answer, the run carries on by itself.${merges}` }
    : { byItself, text: `Once you answer, nothing else starts by itself: Run plan to go on.${merges}` };
}
