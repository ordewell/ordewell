import type { RetryNote, Task, TaskOutputSummary, TaskSkillSnapshot } from '../models/Task';
import { flattenTasksWithParents } from '../models/Task';
import type { PreservedWork, PreviousWork } from '../interfaces/IWorktreeIsolation';
import { SELF_REPO } from './isolationRecord';
import { renderTaskSkills } from './taskSkills';
import { renderInstallGuard, type InstallGuard } from './sharedInstall';
import { filesNote, removedFilesNote, type TurnFile } from './harness/turnFiles';
import { joinPromptParts, type PromptPart } from '../models/PromptPart';
import { betweenRounds, loopRoundOf, type TaskLoop } from '../models/Loop';
import { OWN_MERGE } from './gitExec';
import { quotedMessageArgs } from './landingMessage';
import { afterAllReader } from './AfterAll';
import { REPORT_MAX_CHARS, artifactLines, boundedHandoffLines, findingLines, handoffFrom, namedHandoff, openingLines, wordsFrom, type HandoffDigest, type StoredHandoff } from '../models/Handoff';
import { textHead, textTail } from '../utils/textCut';

const MAX_TAIL_CHARS = 500;
/** Each dependency's share of a dependent's prompt, which carries every direct dependency's handoff (ADR-0047). */
const MAX_HANDOFF_CHARS = 4_000;

export interface PriorOutput {
  /** The dependency's path label, dotted for a subtask (`1.1`). */
  label: string;
  title: string;
  reviewReason: string;
  /** What the dependency handed over (ADR-0047), the tasks it cites named as the plan names them; absent on a plan saved before handoffs. */
  handoff?: HandoffDigest;
  report?: string;
  logTail: string;
  /** Set for a dependency that was skipped: nothing of it landed. `reason` is the skipper's, when they gave one. */
  skipped?: { reason?: string };
  /** Set for the dependent's own loop's check, between rounds: the round its report is from (ADR-0045 L4). */
  round?: { round: number; maxRounds: number };
}

/** The session file holds every task's report, so a runaway one is cut; the whole handoff stays in the attempt's log (ADR-0047). */
function capReport(report: string): string {
  if (report.length <= REPORT_MAX_CHARS) return report;
  return `${textHead(report, REPORT_MAX_CHARS).trimEnd()}\n\n[Report cut by Ordewell at ${REPORT_MAX_CHARS} characters; the whole handoff is in the attempt's log.]`;
}

export function summarizeOutput(reviewReason: string | undefined, output: string, report?: string): TaskOutputSummary {
  const kept = report?.trim();
  return {
    reviewReason: (reviewReason ?? '').trim(),
    ...(kept ? { report: capReport(kept) } : {}),
    logTail: kept ? '' : textTail(output ?? '', MAX_TAIL_CHARS).trim(),
    capturedAt: new Date().toISOString(),
  };
}

/** `allTasks` is the plan tree, read in plan order, so a subtask is named by its dotted label. `id` is the dependency's. */
export function collectDirectDependencyOutputs(task: Task, allTasks: readonly Task[]): (PriorOutput & { id: string })[] {
  const deps = new Set(afterAllReader(allTasks)(task));
  const out: (PriorOutput & { id: string })[] = [];
  for (const { task: dep, label } of flattenTasksWithParents(allTasks)) {
    const skipped = dep.status === 'skipped' ? { ...(dep.skipReason ? { reason: dep.skipReason } : {}) } : undefined;
    // A skip is said even of a task that never ran: the dependent starts without it.
    if (!deps.has(dep.id) || (!dep.outputSummary && !dep.handoff && !skipped)) continue;
    // A check's summary is its latest round's: the loop clears it as the check runs again.
    const round = dep.loop?.body.includes(task.id) && betweenRounds(dep) ? { round: loopRoundOf(dep), maxRounds: dep.loop.maxRounds } : undefined;
    out.push({
      id: dep.id,
      label,
      title: dep.title,
      reviewReason: dep.outputSummary?.reviewReason ?? '',
      ...(dep.handoff ? { handoff: namedHandoff(allTasks, dep.handoff) } : {}),
      report: dep.outputSummary?.report,
      logTail: dep.outputSummary?.logTail ?? '',
      ...(skipped ? { skipped } : {}),
      ...(round ? { round } : {}),
    });
  }
  return out;
}

function indent(text: string): string {
  return text.split('\n').map((l) => (l ? '  ' + l : l)).join('\n');
}

/**
 * A dependency's handoff within its share of the prompt (ADR-0047): the
 * commit and summary, then whole findings in the producer's order, stopping before the
 * first that would pass the ceiling, then the artifacts, which it does not
 * count. A finding is never cut. Those left out are counted from
 * `findingCount`, which includes the ones the plan's digest does not hold,
 * and pointed at where `read` finds them.
 */
function handoffText(handoff: HandoffDigest, label: string): string {
  return boundedHandoffLines(handoff, (more) => `(+${more} more finding${more === 1 ? '' : 's'}; read task #${label})`).join('\n');
}

/** A handoff as a task's first message carried it: the attempt it is from, and the very text. */
export interface CarriedHandoff {
  attempt: number;
  text: string;
}

/**
 * The handoffs `prompt` carries, by task, so a `read` need not send them again
 * (ADR-0047). Each is looked up in the prompt itself: a continue's or a
 * subplanner's holds none, whatever its task depends on. One that does not say
 * which attempt it is from is left out, since a read could not tell it from a
 * later one.
 */
export function carriedHandoffs(task: Task, allTasks: readonly Task[], prompt: string): Map<string, CarriedHandoff> {
  return new Map(collectDirectDependencyOutputs(task, allTasks).flatMap(({ id, label, handoff }) => {
    if (handoff?.attempt === undefined) return [];
    const text = handoffText(handoff, label);
    return prompt.includes(indent(text)) ? [[id, { attempt: handoff.attempt, text }] as const] : [];
  }));
}

/** A plan saved before handoffs has only the report, so its share is cut as it always was. */
function dependencyReport(report: string): string {
  if (report.length <= MAX_HANDOFF_CHARS) return report;
  const head = textHead(report, MAX_HANDOFF_CHARS);
  return `${head}\n(report cut here: ${report.length - head.length} more characters)`;
}

/** Plan order of two path labels: `2` before `10`, and `1.2` before `1.10`. */
function compareLabels(a: string, b: string): number {
  const as = a.split('.').map(Number);
  const bs = b.split('.').map(Number);
  for (let i = 0; i < Math.max(as.length, bs.length); i++) {
    const diff = (as[i] ?? -1) - (bs[i] ?? -1);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** A handoff's findings by their ids, which Ordewell numbers from F1 without gaps. */
function findingRange(count: number): string {
  return count === 1 ? 'F1' : count === 2 ? 'F1 and F2' : `F1 to F${count}`;
}

/** The pull beside the push (ADR-0047): the readable set reaches past the direct dependencies the prompt carries. */
const READ_TASK_NOTE = '`read` reads any of these tasks in full, every finding and its report, and the tasks they depend on too.';

export function renderPriorOutputs(outputs: PriorOutput[]): string {
  if (outputs.length === 0) return '';
  const blocks = outputs
    .sort((a, b) => compareLabels(a.label, b.label))
    .map((o) => {
      const heading = `### Task ${o.label}: ${o.title}`;
      const skip = o.skipped ? `- Skipped${o.skipped.reason ? `: ${o.skipped.reason.replace(/\.$/, '')}` : ' (no reason given)'}. None of its work landed, so it is not in your tree; do not count on it.` : '';
      if (o.skipped && !o.handoff && !o.reviewReason && !o.report && !o.logTail) return `${heading}\n${skip}`;
      const reason = o.reviewReason || '(no review note)';
      // Whose words, and that they are data: what a dependency says is never this task's brief (ADR-0057 R3).
      const output = o.handoff ? `- ${handoffFrom(o.handoff, `#${o.label}`)}\n${indent(handoffText(o.handoff, o.label))}`
        : o.report ? `- ${wordsFrom('Report', `#${o.label}`)}\n${indent(dependencyReport(o.report))}`
        : `- ${wordsFrom('Tail', `#${o.label}`)}\n${o.logTail ? indent(o.logTail) : '  (no output captured)'}`;
      const answer = o.handoff?.findingCount ? `Answer its findings ${findingRange(o.handoff.findingCount)}. ` : '';
      const round = o.round
        ? `- The check of your loop: it failed round ${o.round.round} of ${o.round.maxRounds}, and you are part of the fix. ${answer}Fix what its report found; it runs again once the fix has landed.\n`
        : '';
      return `${heading}\n${skip ? `${skip}\n` : ''}${round}- Review: ${reason}\n${output}`;
    });
  // Only beside a handoff: a plan saved before them reads as it always did.
  const pull = outputs.some((o) => o.handoff) ? `${READ_TASK_NOTE}\n\n` : '';
  return `## Prior task outputs\n\n${pull}${blocks.join('\n\n')}`;
}

/**
 * What a subplanner is handed of the tasks its delegated task depends on
 * (ADR-0057 R12), in the shape a task is: named `above:3`, since its own plan
 * has a #3 too, and that is what its `read` takes.
 */
export function priorOutputsAbove(task: Task, allTasks: readonly Task[]): string {
  const outputs = collectDirectDependencyOutputs(task, allTasks);
  // A child plan's report was written for the plan above: what it lists as open, and the paths it names, are that plan's.
  const reported = outputs.some(({ handoff }) => handoff?.subtree) ? ' What one leaves open is for that plan to decide, not you, and a task a report names as 1:#3 is above:1:#3 to your `read`.' : '';
  return renderPriorOutputs(outputs.map((output) => ({ ...output, label: `above:${output.label}` })))
    .replace('## Prior task outputs', () => `## What the tasks before yours handed over\n\nThey are tasks of the plan above, which finished before this one.${reported}`);
}

export function augmentPromptWithPriorOutputs(task: Task, allTasks: readonly Task[]): string {
  const basePrompt = task.prompt ?? '';
  const outputs = collectDirectDependencyOutputs(task, allTasks);
  if (outputs.length === 0) return basePrompt;
  return `${renderPriorOutputs(outputs)}\n\n${basePrompt}`;
}

/** What a read-only task is told it may do beyond reading (ADR-0050): the tool that keeps its prototype past its worktree. */
export const READ_ONLY_PATCH_NOTE = 'This task is read-only and its worktree is thrown away when it ends. If you build a prototype there, keep it with the `save_patch` tool before you finish: a later task can then apply it.';

/** Where a read-only task reads the web (ADR-0046). What a refusal means, and to report it and not retry, is in both tools' own descriptions. */
export const READ_ONLY_WEB_NOTE = 'Read the web with the `fetch` and `web_search` tools: your runner\'s own web tools are off on this task.';

export interface ComposeOptions {
  /** A read-only task: told of `save_patch` (ADR-0050) and of its web reads (ADR-0046). */
  readOnly?: boolean;
  /** The task's skills as resolved where this attempt runs. */
  skills?: readonly TaskSkillSnapshot[];
  /** An ops task's last attempt, as its output ended (ADR-0020); absent on a first attempt. */
  previousAttempt?: string;
  /** A carry-over: the runner whose usage-limit-paused attempt this one starts from, and what became of that work. */
  carriedOver?: { from: string; work?: PreviousWork; parked?: string; asked?: string; noFiles?: boolean; undeclared?: readonly string[]; stillUndeclared?: readonly string[] };
  /** The AI check's next round, after its body has landed (ADR-0047). */
  loop?: { round: number; previousHandoff?: StoredHandoff; previousReport?: string };
  /** A change task in an isolated run with work that may land beside it: where that lands and how it is taken in (ADR-0013). */
  beside?: LandingBeside;
  /** The run is at Act: a request its runner makes is decided with nobody asked (ADR-0029), so it is told what will be allowed. */
  actsForUser?: boolean;
  /** The installed dependencies the attempt can reach, which are the user's and every task's (ADR-0013). */
  installs?: InstallGuard;
  /** The repositories of its workspace the attempt was given as read-only snapshots (ADR-0014), by path. */
  snapshots?: readonly string[];
  /** The files a person sent that the task was handed, where the session keeps them: named under the brief. */
  files?: readonly TurnFile[];
  /** Those of them the session no longer holds (Remove attachments, a trim): named under the brief by name alone. */
  removedFiles?: readonly TurnFile[];
}

/**
 * Under the brief they belong to: each file's path, for the runner to read
 * where the session keeps it, with no copy. A runner's own sandbox may let it
 * write there, so it is told the folder is not its own. One since removed is
 * named with no path, which would only send the runner looking.
 */
export function withFiles(brief: string, files: readonly TurnFile[] | undefined, removed: readonly TurnFile[] | undefined): string {
  const notes = [
    ...(files?.length ? [`${filesNote(files)}\nRead each where it is: the folder is read-only and outside your worktree. Copy one into the worktree only where the brief asks for the file there.`] : []),
    ...(removed?.length ? [removedFilesNote(removed)] : []),
  ];
  return [brief, ...notes].filter((t) => t !== '').join('\n\n');
}

/** Where a change task in an isolated run finds what lands beside it, read from the run's record as its attempt is spawned. */
export interface LandingBeside {
  /** The run's integration branch, one name in every repository of the run. */
  integrationBranch: string;
  /** The message of the merge that takes it in: `landingMessage('take-in', …)`. */
  message: string;
  /** The task's repositories by their path in the workspace: `.` alone for a lone repository. */
  repos: readonly string[];
}

/**
 * Every task of the plan that waits for `task`, directly or through others, a
 * subtask of one among them. A subtask is held to its ancestors' dependencies,
 * not to its ancestors (ADR-0034), so `task`'s own subtasks do not wait for it.
 */
function waitingFor(task: Task, plan: readonly Task[]): Set<string> {
  const flat = flattenTasksWithParents(plan);
  const depsOf = afterAllReader(plan);
  const waits = new Map(flat.map(({ task: t, parent }) => [t.id, { deps: depsOf(t), parent: parent?.id }]));
  const found = new Set<string>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const [id, { deps, parent }] of waits) {
      if (found.has(id) || !(deps.some((d) => d === task.id || found.has(d)) || (parent !== undefined && found.has(parent)))) continue;
      found.add(id);
      grew = true;
    }
  }
  return found;
}

/**
 * Whether work of the plan may land on the integration branch while `task`
 * runs: another task, not finished, whose work lands, that does not wait for
 * it, its parent and its own subtasks included, which start with it
 * (ADR-0034). Its dependencies landed before it started, and what waits for it
 * starts after it lands. Whether a
 * task's work lands is `landsWork`'s, the caller's: a read-only task lands
 * nothing (ADR-0046), an ops task works in the checkout (ADR-0020), and which
 * a task is depends on the mode its runner tags read-only, which only the
 * caller knows.
 */
export function landsBeside(task: Task, plan: readonly Task[], landsWork: (sibling: Task) => boolean): boolean {
  const after = waitingFor(task, plan);
  return flattenTasksWithParents(plan).some(({ task: t }) => t.id !== task.id && !after.has(t.id)
    && t.status !== 'completed' && t.status !== 'skipped' && landsWork(t));
}

/**
 * What a change task is told of the work landing beside it (ADR-0013): its
 * worktree was cut from the integration tip when it started, so a sibling
 * that lands later is not in it. It takes that work in itself, with the merge
 * a repair writes the other way round (ADR-0015), and never a stand-in. Work
 * that has not landed it waits for with `wait_for` (ADR-0074), which every
 * change attempt told this has: its token is a change task's.
 */
export function renderLandingBeside(beside: LandingBeside): string {
  const branch = `\`${beside.integrationBranch}\``;
  const merge = `git merge ${OWN_MERGE.join(' ')} --no-edit ${quotedMessageArgs(beside.message)} ${beside.integrationBranch}`;
  const repos = beside.repos.filter((repo) => repo !== SELF_REPO);
  const takeIn = repos.length === 0
    ? `commit your work and take it in with \`${merge}\``
    : `commit your work and, in each repository of the run (${repos.join(', ')}), run \`${merge}\` inside that repository's directory`;
  return [
    '## Work landing beside yours',
    '',
    `Other tasks of this plan run beside this one, each in its own worktree, and each lands its work on ${branch} when it passes. Your worktree was cut from that branch when this task started: it holds what had landed by then, and nothing since. \`git log --oneline HEAD..${beside.integrationBranch}\` lists what has landed after.`,
    `When code you build or test calls code another task owns, and it is missing or still a stub here, look there first. If that work has landed, ${takeIn}; resolve any conflict so that both sides' intent survives. If you cannot, \`git merge --abort\` puts your worktree back as it was: go on without that work, and never reset your own work away. Take in what has landed once more before you finish, so that what you report was checked against it.`,
    'Never write a stand-in for another task\'s code, fill it in yourself, or build a scratch copy of the project with it filled in: none of that lands, and what you check against it says nothing of the code that will. If the work you need has not landed, never sleep or poll for it: call `wait_for` with the tasks whose work it is, and this attempt ends, its slot goes to other work, and Ordewell continues this session once that work lands. Where wait_for refuses, finish your own part, and once the checks left fail only because that work is missing, stop working on them. Name each such check, and the task whose work it needs, in a finding, and end as your brief\'s done criterion says.',
  ].join('\n');
}

/** A snapshot names no ref of the user's repository (`repoSnapshot`), so git in it answers as if there were no other branch. */
function renderSnapshots(repos: readonly string[]): string {
  return `${repos.map((repo) => `\`${repo}\``).join(', ')}: read-only here, ${repos.length === 1 ? 'a snapshot' : 'snapshots'} where git shows no local branches or other worktrees.`;
}

function renderSinceLastRound(task: Task, allTasks: readonly Task[], loop: NonNullable<ComposeOptions['loop']>): string {
  const lines = ['## Since your last round', '', '### Your previous handoff'];
  if (loop.previousHandoff) {
    // The opening the shared renderer writes, so a commit-only handoff is not blank; the findings stay one line each.
    const previous = namedHandoff(allTasks, loop.previousHandoff);
    lines.push(...openingLines(previous), ...previous.findings.flatMap(({ id, severity, title }) => findingLines({ id, severity, title })), ...artifactLines(previous));
  } else {
    lines.push('Your previous findings are not structured.', loop.previousReport || '(no previous report captured)');
  }
  const body = new Set(task.loop?.body);
  for (const { task: fix, label } of flattenTasksWithParents(allTasks)) {
    if (!body.has(fix.id)) continue;
    lines.push('', `### Task ${label}: ${fix.title}`);
    if (fix.handoff) lines.push(`- ${wordsFrom('Handoff', `#${label}`)}\n${indent(handoffText(namedHandoff(allTasks, fix.handoff), label))}`);
    else if (fix.outputSummary?.report) lines.push(`- ${wordsFrom('Report', `#${label}`)}\n${indent(dependencyReport(fix.outputSummary.report))}`);
  }
  lines.push('', `You are the check, round ${loop.round} of ${task.loop?.maxRounds}. Verify the fix claims against the tree; do not trust its summary. Answer each previous finding by its F number: fixed, still open, or superseded. Report only what still fails and anything new.`);
  return lines.join('\n');
}

/**
 * What an ops task's retry is told (ADR-0020). Its effects are outside the
 * repository and are never rolled back, so the last attempt may have done
 * part of the work already.
 */
function renderPreviousAttempt(output: string): string {
  const tail = output.trim() ? indent(output.trim()) : '  (no output captured)';
  return [
    '## Previous attempt',
    '',
    'This task ran before and did not finish. What it did outside the repository was not undone: before acting, check what already exists — resources, deployments, pushed refs — and do not repeat a step that already took effect.',
    '',
    'The end of its output:',
    tail,
  ].join('\n');
}

/** Where each repo's preserved work is, and how to look at it before recovering it. */
function keptWorkLines(preserved: readonly PreservedWork[], whose: string): string {
  return preserved.map((kept) => {
    const where = kept.repo === SELF_REPO ? `${whose[0].toUpperCase()}${whose.slice(1)}` : `In repository \`${kept.repo}\`, ${whose}`;
    return `${where} is kept on branch \`${kept.branch}\`. `
      + `Inspect it with \`git log ${kept.branch}\` and \`git diff HEAD...${kept.branch}\` before recovering it.`;
  }).join('\n');
}

/**
 * What a continued session is told became of the edits it remembers
 * (ADR-0018, K1). Absent work is in the checkout, where it was left.
 */
/** What a read-only task's continue is told of its earlier attempt's files: they went with its worktree (ADR-0046). */
export const READ_ONLY_CONTINUED_NOTE = 'This task is read-only, so nothing your earlier attempt changed was kept: check the working tree before relying on files you remember.';

export function continuedWorkNote(work: PreviousWork | undefined): string {
  if (!work) return 'Your previous changes are in the working tree (shared workspace).';
  if (work.outcome === 'restored') return 'Your previous changes are in the working tree.';
  return 'Your previous changes conflicted with the integration tip, so this working tree starts at the integration tip. '
    + keptWorkLines(work.preserved, 'your previous work');
}

/**
 * What a Continue of a delegated task tells its subplanner of a restore that fell
 * back. A message passes down the tree (ADR-0055 D17), so it names the task rather
 * than saying "your": a grandchild's worktree did not move.
 */
export function delegatedWorkNote(title: string, work: PreviousWork | undefined): string | null {
  if (work?.outcome !== 'fallback') return null;
  return `What "${title}" left in its worktree conflicted with the integration tip, so that worktree starts at the integration tip. `
    + keptWorkLines(work.preserved, 'that work');
}

/**
 * What a carry-over is told (ADR-0018, U1). A fresh session on another
 * runner finds files it did not write, and nothing of the reasoning behind
 * them, so it is told where they came from and not to trust them as done. A
 * parked task's fresh session is told the same, after what it waited for
 * (ADR-0074), so is a continue whose session could not be taken up, with what
 * it asked (ADR-0018 K1), and so is a retry of work that landed nowhere for writing
 * repos its task did not then declare (ADR-0014).
 */
function renderCarriedOver({ from, work, parked, asked, noFiles, undeclared, stillUndeclared }: NonNullable<ComposeOptions['carriedOver']>): string {
  const moved = parked
    ? `An earlier attempt of this task on ${from} stopped to wait for other tasks' work, and its session cannot be continued, so this is a fresh one. ${parked}`
    : asked
      ? `This task already ran on ${from}, and that session cannot be continued, so this is a fresh one. It was asked to go on with this:\n\n${asked}\n\n`
    : undeclared && stillUndeclared?.length
      // Moved to another runner without its repos widened: that write is still not its to land.
      ? `An earlier attempt of this task on ${from} wrote ${undeclared.join(', ')}, which its repos did not include, so none of its work landed. Its repos still do not include ${stillUndeclared.join(', ')}, and this is a fresh session: undo what that attempt changed in ${stillUndeclared.length === 1 ? 'it' : 'them'}, or none of your work will land either.`
      : undeclared
        ? `An earlier attempt of this task on ${from} wrote ${undeclared.join(', ')}, which its repos did not include then, so none of its work landed. Its repos include ${undeclared.length === 1 ? 'it' : 'them'} now, and this is a fresh session.`
        : `This task was paused on ${from}'s usage limit and moved to you.`;
  const body = noFiles ? moved.trimEnd() : work?.outcome === 'fallback'
    ? `${moved} The work its previous attempt on ${from} left could not be applied on top of the integration tip, so your working tree starts fresh at the integration tip. `
      + `${keptWorkLines(work.preserved, "the previous attempt's work")} It may be unfinished.`
    : `${moved} The files in your working tree come from a previous attempt on ${from} and may be unfinished: check what is already there before building on it. That attempt's session is not continued.`;
  return ['## Work carried over', '', body].join('\n');
}

/**
 * What a loop's AI check is told on every round (ADR-0045 L2): its
 * `task_complete` status is the verdict, so a review that finds problems and
 * reports `done` would pass the round and skip the fix. The runner's generic
 * contract says `done` once the work is complete; this says what complete
 * means for a check, whatever its own prompt says or leaves out.
 */
function renderLoopVerdict(loop: TaskLoop, round: number | undefined): string {
  const ahead = 'A `failed` round with rounds left runs the fix, then this check again; a `failed` last round ends the loop, and the tasks after it wait for the user.';
  const rounds = round === undefined
    ? `It runs at most ${loop.maxRounds} rounds. ${ahead}`
    : round >= loop.maxRounds
      ? `This is round ${round} of ${loop.maxRounds}, the last: a \`failed\` now ends the loop, and the tasks after it wait for the user.`
      : `This is round ${round} of ${loop.maxRounds}. ${ahead}`;
  return [
    '## You are this loop\'s check',
    '',
    'Ordewell reads your `task_complete` status as this check\'s verdict. If you confirm any problem, call `task_complete` with status `failed` and put each confirmed problem in `findings`: that starts the fix. Call it with status `done` only when you confirm none; finishing the check is not a pass. Use `blocked`, which starts no fix, only when you could not do the check, or when it is not converging: your confirmed blocker and major problems have not fallen after two rounds. Then report `blocked` instead of `failed`, say that it is not converging, and still put the problems in `findings`.',
    '',
    rounds,
  ].join('\n');
}

/** A continued check's session holds the block already; a long one may have compacted it away. */
export const LOOP_VERDICT_REMINDER = 'You are this loop\'s check: your `task_complete` status is its verdict, `failed` when you confirm any problem, `done` only when you confirm none, and `blocked` only when you could not check or the check is not converging.';

const CHECKPOINT_INSTRUCTION = [
  '## Human-in-the-loop checkpoints',
  '',
  'When you reach a decision point that requires human judgment — before destructive',
  'operations, after major design decisions, or when multiple viable paths exist — pause',
  'and request input:',
  '',
  '1. Call the `checkpoint` tool with a brief summary of what you are about to do and why human input is needed. The call waits for an answer, from the user or from the supervisor when the user lets it answer for them, and its result is that answer',
  '2. If the result starts with `approved:`: proceed with the action you described',
  '3. If the result starts with `rejected:`: the rest says who answered and why. Adjust your approach and call `checkpoint` again if needed',
].join('\n');

/**
 * What an AFK task is told of `checkpoint`. It rides in the first message, the
 * one text every runner gets, the built-in one included, which reads no
 * completion contract. A checkpoint nobody is there to answer held a headless
 * run's task, and the tasks behind it, for hours.
 */
/**
 * What an AFK task is told when the run is at Act (ADR-0029): a command its
 * runner has to ask about is allowed only in a few plain shapes, and denied
 * otherwise, so it is told those shapes rather than left to find them out.
 */
export const ACT_REQUEST_INSTRUCTION = 'A command your runner has to ask about is decided with no person asked: allowed only in a few plain shapes, denied otherwise. So write a script to a file and run it, instead of a here-document or an inline interpreter (python -c, node -e); delete only inside your own worktree or a folder you made with `mktemp -d`, spelling each path out literally; never touch the git index in the user\'s own checkout; and never ask for privileged or system-level work (docker --privileged, sysctl, mounts, sudo): it belongs in a script task, so report blocked and say what it needs.';

export const UNATTENDED_INSTRUCTION = 'Nobody is watching this task as it runs, and a `checkpoint` call stops it, and every task waiting on it, until someone answers, which can take hours. So decide yourself whatever your brief and the repository let you decide, and record each such decision under the assumptions in your handoff. Call `checkpoint` only before an effect your brief did not authorise that cannot be undone or that reaches outside the workspace, or when you cannot go on without something only a person has: a credential, or a choice your brief leaves open that changes the outcome. Never ask whether to keep waiting, or to confirm what your brief says.';

function isHitlTask(task: Task): boolean {
  return task.autonomy === 'HITL' || task.sliceType === 'HITL';
}

/**
 * A task's first message. How it ends — the `task_complete` call and its
 * report — is in the runner's instructions, not here (`TASK_COMPLETION_CONTRACT`),
 * save what a loop's check's status means, which only a check is told.
 */
export function composeAugmentedPrompt(task: Task, allTasks: readonly Task[], opts?: ComposeOptions): string {
  return joinPromptParts(composePromptParts(task, allTasks, opts));
}

/** {@link composeAugmentedPrompt}'s message as the parts it is joined from, in the order it joins them. */
export function composePromptParts(task: Task, allTasks: readonly Task[], opts?: ComposeOptions): PromptPart[] {
  // First, as how the whole task is to be read: the dependencies' handoffs stay against the brief they inform.
  const unattended = opts?.actsForUser ? `${UNATTENDED_INSTRUCTION} ${ACT_REQUEST_INSTRUCTION}` : UNATTENDED_INSTRUCTION;
  const parts: PromptPart[] = isHitlTask(task) ? [] : [{ kind: 'unattended', title: 'Unattended run', text: unattended }];

  if (opts?.loop && task.type === 'ai' && task.loop && opts.loop.round > 1) {
    parts.push({ kind: 'sinceLastRound', title: 'Since your last round', text: renderSinceLastRound(task, allTasks, opts.loop) });
  }

  const outputs = collectDirectDependencyOutputs(task, allTasks);
  if (outputs.length > 0) parts.push({ kind: 'priorOutputs', title: 'Prior task outputs', text: renderPriorOutputs(outputs) });

  if (opts?.previousAttempt !== undefined) parts.push({ kind: 'previousAttempt', title: 'Previous attempt', text: renderPreviousAttempt(opts.previousAttempt) });

  if (opts?.carriedOver) parts.push({ kind: 'carriedOver', title: 'Work carried over', text: renderCarriedOver(opts.carriedOver) });

  if (opts?.skills?.length) parts.push({ kind: 'skills', title: 'Task skills', text: renderTaskSkills(opts.skills) });

  if (opts?.readOnly) parts.push({ kind: 'readOnly', title: 'Read-only task', text: `${READ_ONLY_PATCH_NOTE}\n\n${READ_ONLY_WEB_NOTE}` });

  const guard = opts?.installs ? renderInstallGuard(opts.installs, opts.readOnly === true) : null;
  if (guard) parts.push({ kind: 'installs', title: 'Installed dependencies', text: guard });

  if (opts?.snapshots?.length) parts.push({ kind: 'snapshots', title: 'Repositories you only read', text: renderSnapshots(opts.snapshots) });

  if (opts?.beside) parts.push({ kind: 'landingBeside', title: 'Work landing beside yours', text: renderLandingBeside(opts.beside) });

  // Near the brief it corrects, and marked as whose it is: the runner reads it as a correction to how, not a new task (ADR-0029).
  if (task.retryNote) parts.push({ kind: 'retryNote', title: retryNoteTitle(task.retryNote), text: renderRetryNote(task.retryNote) });

  if (isHitlTask(task)) parts.push({ kind: 'checkpoint', title: 'Human-in-the-loop checkpoints', text: CHECKPOINT_INSTRUCTION });

  // Last, against the check's own words: past its dependencies' handoffs, the block a runner reads just before its task is the one it acts on.
  if (task.type === 'ai' && task.loop) parts.push({ kind: 'loopCheck', title: 'You are this loop\'s check', text: renderLoopVerdict(task.loop, opts?.loop?.round) });

  parts.push({ kind: 'brief', title: 'Brief', text: withFiles(task.prompt ?? '', opts?.files, opts?.removedFiles) });
  return parts;
}

/**
 * The board's pins after a first message (ADR-0057 R10), as their own part
 * when the message has parts. Without pins the message is left as it was.
 */
export function withBoardPins(composed: { prompt: string; parts?: PromptPart[] }, pins: readonly string[]): { prompt: string; parts?: PromptPart[] } {
  if (pins.length === 0) return composed;
  const text = pins.join('\n');
  return {
    prompt: `${composed.prompt}\n\n${text}`,
    ...(composed.parts ? { parts: [...composed.parts, { kind: 'boardPins', title: 'Board pins', text }] } : {}),
  };
}

function retryNoteTitle(note: RetryNote): string {
  return `The ${note.by === 'supervisor' ? 'supervisor' : 'planner'}'s note for this attempt`;
}

export function renderRetryNote(note: RetryNote): string {
  const who = note.by === 'supervisor' ? 'supervisor' : 'planner';
  return `## ${retryNoteTitle(note)}\n\nThe last attempt at this task ended without passing, and the ${who} retried it with this note for this attempt. The task below is unchanged; read the note as a correction to how you go about it:\n\n${note.text}`;
}

/**
 * The first turn of a continue (ADR-0018, K1): the user's message, then a
 * short reminder of the protocol. The resumed session already holds the
 * original prompt, so it is not sent again. The attempt supplies what happened
 * to its previous work once its working directory has been prepared.
 */
export function composeContinuationPrompt(task: Task, message: string, opts: { ops?: boolean } = {}): string {
  const reminder = [
    opts.ops
      ? '(Ordewell) You are continuing this task in the same session, in the same checkout. What your earlier attempt did outside the repository was not undone: check what already exists before acting again.'
      : '(Ordewell) You are continuing this task in the same session. Check the working tree before relying on the files remembered from your earlier attempt.',
  ];
  if (task.type === 'ai' && task.loop) {
    reminder.push(LOOP_VERDICT_REMINDER);
  }
  if (isHitlTask(task)) {
    reminder.push('If you reach a decision that needs human judgment, call the `checkpoint` tool: its result starts with `approved:` or `rejected:`, the rest saying who answered and, for a rejection, why.');
  }
  return `${message.trim()}\n\n---\n${reminder.join('\n\n')}`;
}
