import { flag, hasFlag, readLastSession, workspaceOf } from '../utils';
import { limitAnswers } from '../utils/limitAnswers';
import { iconFor, screenRows, sessionGoalPreview, taskIcon } from '../utils/output';
import type { ApiClient } from '../apiClient';
import { inset, sanitize, visibleQuestion } from '../tui/ansi';
import { wholeTitle } from './belowRoot';
import { askedText } from '../tui/askedText';
import { safeJson } from './fullPlan';
import { isInterrupted, statusName, CLOSING_TURN_BOUND_MS, WAKE_DEBOUNCE_MS, handoffBranchName, holdLabel, isRepoGroup, loopBodyLabel, loopBodyRound, loopCheckLabel, loopCheckState, repairWaitLabel, repoResultLines, resumeTime, runnerLabel, skippedLabel, SUPERVISOR_LEVEL_LABEL, taskStartedNotice, truncateCheckpointSummary, WAITS_FOR_APPROVAL_LABEL, walkPlan, type Escalation, type EscalationKind, type ExecutionSummary, type RunLimit, type SerializedTaskStatus, type SupervisorLevel, type Task } from '@ordewell/core';
import { allTasksOf } from '../utils/tasks';
import { connect, headlessSignedOut, refuseBareWord, scriptBodyLines } from './shared';
import { taskHandoffLines } from './taskHandoff';

const inLine = (label: string): string => label.charAt(0).toLowerCase() + label.slice(1);

/** A task's status; a run joined midway holds the plan's looser `type` and `research`. */
type TaskLine = Omit<SerializedTaskStatus, 'type' | 'research'> & { type?: string; research?: boolean };

/** A task no plan read so far holds: a status update carries no order, so its id's tail. */
const unknownRef = (id: string): string => `#${id.slice(-4)}`;

/**
 * What a loop's check or body task says of its place in the loop (ADR-0045),
 * read off the statuses the stream has sent; null for a task in no loop.
 * `refOf` names the check as its own line does.
 * `repeating` is whether a check between rounds goes on, which a body task
 * that failed or was skipped stops, and so does nothing being left to run it.
 */
function loopNote(task: TaskLine, all: readonly TaskLine[], refOf: (id: string) => string): { text: string; repeating: boolean } | null {
  if (task.loop) {
    const check = { id: task.id, status: task.status, loop: task.loop, loopRound: task.loopRound, ...(task.verdict ? { verdict: task.verdict } : {}) };
    const halted = task.loop.body.some((id) => ['failed', 'skipped'].includes(all.find((t) => t.id === id)?.status ?? ''));
    const state = loopCheckState(check, !halted && !task.loopStranded);
    return { text: loopCheckLabel(check, state), repeating: state === 'repeating' };
  }
  const check = all.find((t) => t.loop?.body.includes(task.id));
  if (!check?.loop) return null;
  return { text: loopBodyLabel(refOf(check.id), loopBodyRound({ status: check.status, loopRound: check.loopRound }, task.status), check.loop.maxRounds), repeating: false };
}

/** What a wait says, whole, with no line of it standing where this command's own lines start. */
const wordsOf = (wait: Escalation): string => inset(sanitize(askedText(wait, wait.reason)).replace(/[.\s]+$/, ''));

/**
 * Resolve the session every execution command acts on: `--session-id`, else the
 * one `ordewell plan` last created.
 */
export function resolveSessionId(subArgs: string[]): string {
  const explicit = flag(subArgs, '--session-id');
  if (explicit) return explicit;

  const workspace = workspaceOf(subArgs);
  const last = readLastSession(workspace);
  if (!last) {
    console.error(`No session specified. Use --session-id <id> or run \`ordewell plan\` in ${workspace} first.`);
    process.exit(1);
  }
  console.error(`Using last session: ${last.sessionId} ("${sessionGoalPreview(last.goal, 50)}")`);
  return last.sessionId;
}

/**
 * The exit status of a run that ended with a task failed or blocked. 1 stays
 * the command's own failure (no daemon, a refused start), so a script tells
 * "the work failed" from "the command did".
 */
export const RUN_FAILED_EXIT = 2;

/**
 * The exit status of `ordewell run --unattended` when the run waits on a
 * person nobody unattended will answer: it is left in the daemon as it stands.
 */
export const RUN_WAITS_EXIT = 3;

/** The exit status of `ordewell run --stop-on-limit` when the run stood still on a usage limit and was stopped, its work kept. */
export const RUN_LIMIT_EXIT = 4;

/** How long a run has to stand still on a limit before `--stop-on-limit` stops it: what follows a pause is told of a second late. */
const LIMIT_STANDS_MS = 3_000;

/**
 * How often `--stop-on-limit` asks how the run stands. An update goes out when
 * something moves, so one that fell quiet may have said its last word a moment
 * before it stood still, and there is no next one.
 */
const LIMIT_ASKED_EVERY_MS = 10_000;

/** Why a follower came back, and with what: `ended` null for a run that was stopped. */
type Followed =
  | { outcome: 'ended'; summary: ExecutionSummary | null }
  | { outcome: 'waits'; waits: Escalation[] }
  | { outcome: 'limit'; limit: RunLimit; stopped: string[] };

/** What `ordewell run` is told to do where it would otherwise wait. */
export interface FollowOptions {
  onBlocked?: OnBlocked;
  /** Return once a wait on a person stands that nobody unattended answers. */
  unattended?: boolean;
  /** Stop the run once it stands still on a usage limit, and return. */
  stopOnLimit?: boolean;
  /** Say how it ended as one JSON document on stdout, and everything else beside it. */
  json?: boolean;
}

/**
 * What each escalation is to `--unattended`, written out so that a kind core
 * adds fails to compile until someone decides (as `ONLY_A_PERSON` in core's
 * escalations does). The run never ends behind a person's wait: TaskOrchestrator
 * waits on the user for a task that is not failed, so a kind left out is
 * followed for good.
 *
 * `person`: a wait a person answers, counted as soon as it is listed, though
 * other tasks may still run. At Act the supervisor is woken to each, so the
 * follower waits for its turn on it.
 *
 * `start`: what alone keeps a task from starting. Listed as soon as nothing
 * else holds the task, so it counts only once the daemon says the run waits on
 * the user (`waitsOnUser`): beside work still going on it is not the run's
 * wait. No supervisor is woken to one (ADR-0057 R4).
 *
 * `none`: no reason to return, each for the reason beside it.
 */
const UNATTENDED_WAIT: Record<EscalationKind, 'person' | 'start' | 'none'> = {
  checkpoint: 'person',
  input: 'person',
  approval: 'person',
  'on-hold': 'person',
  conflict: 'person',
  'landing-failed': 'person',
  'files-changed': 'person',
  // Listed only with no reset time: a run held for one resumes by itself, and lists none.
  'usage-limit': 'person',
  'by-hand': 'start',
  'merge-gate': 'start',
  unapproved: 'start',
  'no-prompt': 'start',
  // A task's end: once nothing else can move, the run ends on it, and exits 2.
  failed: 'none',
  'out-of-rounds': 'none',
  // The run's own, with no task: a dirty tree's block has its own event, which
  // the follower answers or stops on; Merge all is listed only once nothing
  // moves the run and no merge gate stands in its place, and a planner reply
  // only once the run is no longer open, so the run's end has come for both.
  'blocked-run': 'none',
  'merge-all': 'none',
  planner: 'none',
};

const isStartWait = (kind: EscalationKind): boolean => UNATTENDED_WAIT[kind] === 'start';

/** What a task's own wait is called on its line, for the waits only a person moves on. */
const OWN_WAIT_LABEL: Partial<Record<EscalationKind, string>> = {
  conflict: 'Landing conflict',
  'landing-failed': 'Landing refused',
  'files-changed': 'Changed your checkout',
  'usage-limit': 'Usage limit',
};

/**
 * How long a wait has to stand before `--unattended` returns on it: the status
 * update that drops an answered wait may trail the answer by a second.
 */
const WAIT_STANDS_MS = 2_000;

/** At Act, how long a start wait stands: a wake the idle run owes for anything else begins within its merge window. */
const START_WAIT_STANDS_AT_ACT_MS = WAKE_DEBOUNCE_MS + WAIT_STANDS_MS;

/** A run's own settings, as a plan or a run view carries them. */
type RunSettingsOf = { supervisorLevel?: SupervisorLevel; unsupervised?: string } | undefined;

/** The level the run acts at now, when the settings say: a supervisor that stood down leaves it unsupervised, which is Off. */
const levelOf = (settings: RunSettingsOf): SupervisorLevel | null => (settings?.unsupervised ? 'off' : settings?.supervisorLevel ?? null);

/**
 * Who answers a task waiting on a person, unattended (ADR-0029): at Act the
 * supervisor is woken to it; below Act nobody is, so the run waits for good.
 */
function whoAnswers(level: SupervisorLevel | null): string {
  if (level === null) return '';
  return level === 'act'
    ? ' The supervisor has been woken to answer it.'
    : ' Nobody answers it unattended: it waits until someone does. `ordewell supervisor act` lets the supervisor answer in new sessions.';
}

/**
 * Who releases a task on hold, unattended: at Act the supervisor is woken to
 * it when a turn of its ends leaving it held, or once the run is idle behind it
 * (ADR-0057 R4); below Act nobody is.
 */
function whoReleases(level: SupervisorLevel | null): string {
  if (level === null) return '';
  return level === 'act'
    ? ' The supervisor is woken to it when a turn of its ends with it still held, or once nothing else can run.'
    : ' Nobody releases it unattended: it waits until someone does. `ordewell supervisor act` lets the supervisor act in new sessions.';
}

/** The commands that start a task on hold again, by what its wait offers, and the skip that lets what needs it go ahead. */
function releasing(wait: Escalation, ref: string): string {
  const commands = wait.options.flatMap((o) => (o.id === 'retry' ? ['retry'] : o.id === 'force-start' ? ['force-start'] : o.id === 'complete' ? ['complete'] : []));
  const all = [...commands, 'skip'].map((c) => `\`ordewell ${c} ${ref}\``);
  return all.length === 1 ? all[0] : `${all.slice(0, -1).join(', ')} or ${all[all.length - 1]}`;
}

/**
 * What `ordewell continue` (retry_task from "session") does to a task's own
 * wait, said beside the inbox for whoever has no TUI: core lands the kept work
 * of a refused landing, and resumes a usage-limit pause whose wait offers a
 * resume. It refuses a conflict, a changed checkout and a pause with no saved
 * session, so those name none.
 */
function continuing(wait: Escalation, ref: string): string {
  const does = wait.options.some((o) => o.id === 'land') ? 'lands the kept work and runs nothing again, the message unread'
    : wait.options.some((o) => o.id === 'resume') ? 'resumes its saved session with the message'
      : null;
  return does ? `, and so does \`ordewell continue ${ref} "<message>"\` without it, which ${does}; or` : ', or';
}

/** The run's level, as the session holds it; null when the daemon cannot say. */
async function sessionLevel(api: ApiClient, sessionId: string): Promise<SupervisorLevel | null> {
  try {
    return (await api.getSettings(sessionId)).run.supervisorLevel ?? null;
  } catch {
    return null;
  }
}

/** A task's reference with no `#`, which a shell would read as a comment. */
const bare = (ref: string): string => ref.replace(/^#/, '');

/**
 * Follow a session's execution to completion, redrawing one line per task.
 * Shared by `run` and `approve` — both hand the orchestrator work and then
 * watch the same stream, and a second copy of the redraw would drift.
 *
 * It returns when the daemon says the run's end stands (`run_concluded`):
 * at Act, after the supervisor's closing turn, which may continue the run
 * (ADR-0029). A run that ended with a task failed or blocked sets
 * {@link RUN_FAILED_EXIT}; a stopped run leaves the status alone.
 *
 * `unattended` returns, with {@link RUN_WAITS_EXIT}, once a wait on a person
 * stands that nobody unattended answers: at Act, after a supervisor turn that
 * began once it stood and left it standing; below Act, as soon as it stands.
 * The run is left as it is, nothing answered: it is the follower that stops
 * waiting, so it is neither a deadline nor a default answer (ADR-0053).
 *
 * `stopOnLimit` stops the run, with {@link RUN_LIMIT_EXIT}, once nothing of it
 * is at work or can start before a usage limit resets (ADR-0018 U1): a machine
 * paid by the minute then waits for nothing. The Stop is the user's own, so a
 * paused task keeps its worktree and its session for `ordewell resume-run`.
 *
 * `tasks` is the plan as the caller read it, which names the task lines until
 * the stream sends a newer one.
 *
 * `start` is the call that hands over the work, made only once the stream is
 * open: what it starts can answer before the call returns — a dirty tree's
 * block is broadcast from inside it — and a stream opened afterwards waited
 * for a run that never began. What it prints goes through the `above` it is
 * given, or the next redraw of the task lines would erase it.
 */
export async function followExecution(
  api: ApiClient,
  sessionId: string,
  start: (above: (print: () => void) => void) => Promise<unknown>,
  options: FollowOptions = {},
  tasks: readonly Task[] = [],
): Promise<void> {
  const level = await sessionLevel(api, sessionId);
  if (level) {
    process.stderr.write(`· Supervisor: ${SUPERVISOR_LEVEL_LABEL[level]}.\n`);
    if (level !== 'act') process.stderr.write('· A task waiting on a person waits until someone answers it.\n');
  }
  const followed = await followRun(api, sessionId, start, options, level, tasks);
  const failed = followed.outcome === 'ended' && !!followed.summary && (followed.summary.failed > 0 || blockedOf(followed.summary) > 0);
  if (followed.outcome === 'waits') process.exitCode = RUN_WAITS_EXIT;
  else if (followed.outcome === 'limit') process.exitCode = RUN_LIMIT_EXIT;
  else if (failed) process.exitCode = RUN_FAILED_EXIT;
  if (options.json) console.log(safeJson(endOf(sessionId, followed, failed)));
}

/** How a followed run ended, for a script to read. */
function endOf(sessionId: string, followed: Followed, failed: boolean): Record<string, unknown> {
  switch (followed.outcome) {
    case 'waits': return { sessionId, outcome: 'waits', waits: followed.waits.map(({ kind, task, reason }) => ({ kind, task: task?.ref.replace(/^#/, ''), title: task?.title, reason })) };
    case 'limit': return { sessionId, outcome: 'limit', limit: { ...followed.limit, runners: followed.limit.runners.map((one) => ({ ...one, name: runnerLabel(one.runner) })) }, stopped: followed.stopped };
    case 'ended': return followed.summary
      ? { sessionId, outcome: failed ? 'failed' : 'done', summary: { ...followed.summary, blocked: blockedOf(followed.summary) } }
      : { sessionId, outcome: 'stopped' };
  }
}

/** When a limit resets, for a person: their clock, and the zone it is in, since a CI log is read elsewhere. */
function resetWords(resetsAt: string | null): string {
  if (!resetsAt) return ', and it did not say until when';
  const at = new Date(resetsAt);
  const zone = new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' }).formatToParts(at).find((part) => part.type === 'timeZoneName')?.value;
  return ` until ${resumeTime(at)}${zone ? ` ${zone}` : ''}`;
}

/** What a dirty tree's block is answered with, from the flag given. */
type OnBlocked = 'last-commit' | 'shared';

/** Older summaries left blocked out: what neither completed nor failed nor was skipped. */
const blockedOf = (summary: ExecutionSummary): number => summary.blocked ?? (summary.total - (summary.completed || 0) - (summary.failed || 0) - (summary.skipped || 0));

/**
 * {@link followExecution}'s stream, through a dirty tree's block, to why it
 * came back.
 */
async function followRun(
  api: ApiClient,
  sessionId: string,
  start: (above: (print: () => void) => void) => Promise<unknown>,
  options: FollowOptions,
  startLevel: SupervisorLevel | null,
  tasks: readonly Task[],
): Promise<Followed> {
  const { onBlocked, unattended = false, stopOnLimit = false, json = false } = options;
  let level = startLevel;
  let concluded: ExecutionSummary | null = null;
  // At Act the follower waits on the supervisor's closing turn, never past
  // the longest that turn may run once it can (ADR-0029): a daemon that never
  // says so leaves the tasks' outcomes as the answer. A user's planner turn
  // holds the closing turn back for as long as it lasts, so the bound counts
  // from when none is open, and afresh at each supervisor turn's start.
  let ended: ExecutionSummary | null = null;
  let closingBound: ReturnType<typeof setTimeout> | undefined;
  let awaitingClose = false;
  const userTurns = new Set<string>();
  const rearm = (): void => {
    clearTimeout(closingBound);
    if (awaitingClose && userTurns.size === 0) closingBound = setTimeout(noteOverdue, CLOSING_TURN_BOUND_MS);
  };
  const stopBound = (): void => {
    awaitingClose = false;
    clearTimeout(closingBound);
  };
  let noteOverdue: () => void = () => {};
  const overdue = new Promise<'overdue'>((resolve) => { noteOverdue = () => resolve('overdue'); });
  const refs = new Map<string, string>();
  const titles = new Map<string, string>();
  /** Take each task's number, the one `ordewell status` gives it, and its title off a plan: a status update carries neither. */
  const nameFrom = (plan: Iterable<{ task: { id: string; title: string }; label: string }>): void => {
    for (const { task, label } of plan) {
      refs.set(task.id, `#${label}`);
      titles.set(task.id, task.title);
    }
  };
  nameFrom(walkPlan(tasks));
  /** A newer plan renumbers: name the tasks afresh, drop the removed ones, and redraw, since its status update came first. */
  const renameFrom = (plan: Parameters<typeof nameFrom>[0]): void => {
    refs.clear();
    titles.clear();
    nameFrom(plan);
    for (const id of taskStates.keys()) if (!refs.has(id)) taskStates.delete(id);
    if (lastPrinted) printStatus([]);
  };
  const refOf = (id: string): string => refs.get(id) ?? unknownRef(id);
  const supervisorTurns = new Set<string>();
  const waitsSaid = new Set<string>();
  /** When the planner's context pause began, once it is said: the plan goes out again and again while it lasts. */
  let pauseSaid: string | null = null;
  let blocked: string | null = null;
  let fromLastCommit = false;
  const taskStates = new Map<string, TaskLine>();
  let lastPrinted = '';
  /** The task lines while nothing is written below them on a terminal, so they can be redrawn in place. */
  let live = '';

  /**
   * Take the task lines off the screen, to be drawn again. Measured now, since
   * most terminals wrap them afresh when resized. Lines taller than the screen
   * stay as they are: the cursor cannot reach the ones that scrolled away.
   */
  const lift = (): void => {
    if (!live) return;
    const { columns, rows } = process.stderr;
    const height = live.split('\n').reduce((sum, line) => sum + screenRows(line, columns || Infinity), 0);
    if (height >= (rows || Infinity)) live = '';
    else process.stderr.write('\x1b[1A\x1b[2K'.repeat(height));
  };
  /** Print what stays on screen: above the task lines, which a redraw would otherwise erase it with. */
  const above = (print: () => void): void => {
    lift();
    print();
    if (live) process.stderr.write(live + '\n');
  };
  /** Nothing printed here is painted by Ordewell, so what a title or a message would have the terminal do is dropped. */
  const note = (text: string): void => above(() => process.stderr.write(sanitize(text)));
  /** Print how the run went, below the task lines, which then stay as they are. */
  const say = (text: string): void => {
    live = '';
    (json ? console.error : console.log)(text);
  };

  function printStatus(tasks: SerializedTaskStatus[]): void {
    for (const t of tasks) {
      taskStates.set(t.id, t);
    }
    const entries = Array.from(taskStates.values());
    const lines: string[] = [];
    for (const t of entries) {
      const loop = loopNote(t, entries, refOf);
      // Between rounds a check is stored failed, and no failure while its fix runs.
      const icon = loop?.repeating ? iconFor('pending') : taskIcon(t);
      // One a restart cut has no failed verdict to shout: why it was cut is the line.
      const verdict = t.verdict
        ? `: ${isInterrupted(t) ? '' : `${t.verdict.outcome.toUpperCase()}: `}${sanitize(t.verdict.reason).slice(0, 60)}`
        : '';
      // Nothing starts it on its own (ADR-0035), so a line that only said "pending" would read as next in line.
      const known = refs.get(t.id);
      const waits = t.waitsForApproval ? `: ${inLine(WAITS_FOR_APPROVAL_LABEL)}: \`ordewell force-start ${known ? bare(known) : '<id>'}\` approves it, \`ordewell run\` approves all` : '';
      const kind = t.type === 'script' ? ' [SCR]' : t.research ? ' [RES]' : '';
      const title = sessionGoalPreview(titles.get(t.id) ?? '', 40);
      lines.push(`  ${icon} ${refOf(t.id)}${title ? ` ${title}${kind} ·` : kind} ${statusName(t)}${verdict}${waits}${loop ? ` · ↻ ${inLine(loop.text)}` : ''}`);
      if (t.holdReason) lines.push(`      ${sanitize(holdLabel(t.holdReason))}`);
      if (t.isolation?.state === 'conflict' && t.isolation.repairWaits) lines.push(`      ${repairWaitLabel(t.isolation.repairWaits)}`);
      if (t.status === 'skipped') lines.push(`      ${sanitize(skippedLabel(t.skipReason ?? null))}`);
      // How it ended, before the next task's line: the same block `status` prints (ADR-0047).
      if (t.handoff && (t.status === 'completed' || t.status === 'failed')) lines.push(...taskHandoffLines(t.handoff, '      ').map(sanitize));
    }
    const output = lines.join('\n');
    if (output !== lastPrinted && output.trim()) {
      lift();
      process.stderr.write(output + '\n');
      lastPrinted = output;
      live = process.stderr.isTTY ? output : '';
    }
  }

  // `--unattended`: each wait on a person standing, with the count of supervisor
  // turns begun when it was first seen, so a turn that began after it is its turn.
  let standing = new Map<string, { wait: Escalation; turnsBefore: number }>();
  let turnsBegun = 0;
  let turnsEnded = 0;
  /** The daemon said, last, that the run moves only when a person acts. */
  let runWaitsOnUser = false;
  let standsCheck: ReturnType<typeof setTimeout> | undefined;
  let noteWaits: () => void = () => {};
  const waitsOnPerson = new Promise<'waits'>((resolve) => { noteWaits = () => resolve('waits'); });
  const unanswered = (): Escalation[] => {
    const all = [...standing.values()];
    if (level !== 'act') return all.map(({ wait }) => wait);
    const turned = ({ turnsBefore }: { turnsBefore: number }): boolean => turnsEnded > turnsBefore && turnsBegun === turnsEnded;
    // No turn is woken to a start wait, but one in flight, or owed to a person's wait beside it, may still move the run.
    const owed = all.some((s) => !isStartWait(s.wait.kind) && !turned(s));
    return all.filter((s) => (isStartWait(s.wait.kind) ? turnsBegun === turnsEnded && !owed : turned(s))).map(({ wait }) => wait);
  };
  const judgeWaits = (): void => {
    if (!unattended) return;
    clearTimeout(standsCheck);
    const waits = unanswered();
    const stands = level === 'act' && waits.some((w) => isStartWait(w.kind)) ? START_WAIT_STANDS_AT_ACT_MS : WAIT_STANDS_MS;
    if (waits.length > 0) standsCheck = setTimeout(() => { if (unanswered().length > 0) noteWaits(); }, stands);
  };
  const noteEscalations = (list: readonly Escalation[]): void => {
    const counted = (w: Escalation): boolean => UNATTENDED_WAIT[w.kind] === 'person' || (runWaitsOnUser && isStartWait(w.kind));
    standing = new Map(list.filter((w) => counted(w) && w.task).map((w) => [w.id, standing.get(w.id) ?? { wait: w, turnsBefore: turnsBegun }]));
    judgeWaits();
  };

  // `--stop-on-limit`: the limits the run stands still on, as the newest update has them.
  let limited: RunLimit | undefined;
  let limitCheck: ReturnType<typeof setTimeout> | undefined;
  let noteLimit: () => void = () => {};
  const standsOnLimit = new Promise<'limit'>((resolve) => { noteLimit = () => resolve('limit'); });
  const judgeLimit = (now: RunLimit | undefined): void => {
    if (!stopOnLimit) return;
    // Each update carries it whole, so an unchanged one leaves the clock running.
    if (!now || !limited) {
      clearTimeout(limitCheck);
      if (now) limitCheck = setTimeout(() => void confirmLimit(), LIMIT_STANDS_MS);
    }
    limited = now;
  };
  const askLimit = (): Promise<RunLimit | undefined> => api.getSession(sessionId).then(({ run }) => run?.limited, () => undefined);
  // An answer may come behind an update that is newer, and a Stop cuts work: so the daemon has the last word.
  const confirmLimit = async (): Promise<void> => {
    const now = await askLimit();
    if (!limited) return;
    limited = now;
    if (now) noteLimit();
  };

  const limitAsked = stopOnLimit ? setInterval(() => void askLimit().then(judgeLimit), LIMIT_ASKED_EVERY_MS) : undefined;

  let pausedAtGate = false;
  let noteBlocked: () => void = () => {};
  const blockedSeen = new Promise<void>((resolve) => { noteBlocked = resolve; });
  let settleReady: (error?: Error) => void = () => {};
  const streamReady = new Promise<void>((resolve, reject) => {
    settleReady = (error) => (error ? reject(error) : resolve());
  });
  const stream = api.streamExecution(sessionId, (event) => {
    // An update leaves out what has not moved, so joining a run starts from the whole of it.
    if (event.type === 'run_snapshot') {
      for (const { task } of walkPlan(event.view.tasks)) taskStates.set(task.id, { ...task, verdict: task.verdict ?? null });
      renameFrom(walkPlan(event.view.tasks));
      level = levelOf(event.view.runSettings) ?? level;
      if (event.view.activity) runWaitsOnUser = event.view.activity.waitsOnUser === true;
      if (event.view.escalations) noteEscalations(event.view.escalations);
      judgeLimit(event.view.limited);
    }
    if (event.type === 'plan_generated' && 'tasks' in event.plan) {
      renameFrom(walkPlan(event.plan.tasks));
      level = levelOf(event.plan.runSettings) ?? level;
      // A supervisor that stood down leaves its waits to nobody.
      judgeWaits();
      if (event.turnId && supervisorTurns.has(event.turnId)) note('· The supervisor edited the plan.\n');
      // A wait on a person like any other: the turn on it, the closing turn at Act among them, goes on only on a Retry.
      const pause = event.plan.plannerContextPause;
      if (pause && pause.at !== pauseSaid) note('· The planner is paused on its context, and its turn waits: `ordewell compact retry` carries it on. Nobody does that unattended: it waits until someone does.\n');
      pauseSaid = pause?.at ?? null;
    }
    if (event.type === 'planner_turn_started') {
      (event.supervisor ? supervisorTurns : userTurns).add(event.turnId);
      if (event.supervisor) turnsBegun++;
      rearm();
      judgeWaits();
    }
    if (event.type === 'planner_turn_ended') {
      userTurns.delete(event.turnId);
      if (supervisorTurns.has(event.turnId)) turnsEnded++;
      rearm();
      judgeWaits();
    }
    if (event.type === 'planner_message' && event.supervisor && event.content.trim()) {
      note(`· Supervisor: ${inset(sanitize(event.content).trim(), '  ')}\n`);
    }
    if (event.type === 'execution_action' && event.record.actor === 'supervisor' && event.record.outcome === 'done') {
      note(`· ${inset(sanitize(event.text))}\n`);
    }
    if (event.type === 'task_started') {
      // The closing turn continued the run: its next end starts the bound afresh.
      stopBound();
      // Its title alone: the order it carries is its place among its siblings, not a subtask's number.
      titles.set(event.taskId, event.title);
      note(`· ${taskStartedNotice(wholeTitle(event.title), event.runner)}\n`);
    }
    if (event.type === 'checkpoint') {
      const ref = refs.get(String(event.taskId)) ?? String(event.taskId);
      if (event.atLimit) note(`· Token limit: ${ref} ${truncateCheckpointSummary(visibleQuestion(event.summary))} ${limitAnswers(bare(ref))}\n`);
      else note(`· Checkpoint: ${ref} ${wholeTitle(event.taskTitle)}: ${truncateCheckpointSummary(visibleQuestion(event.summary))}: \`ordewell checkpoint ${bare(ref)} approve|reject [reason]\` answers it.${whoAnswers(level)}\n`);
    }
    if (event.type === 'status_update' && event.activity) runWaitsOnUser = event.activity.waitsOnUser === true;
    if (event.type === 'status_update') judgeLimit(event.limited);
    if (event.type === 'status_update' && event.escalations) {
      for (const wait of event.escalations) {
        if (wait.task && wait.plan) {
          // A task's id means nothing outside its plan, so it names none of the root's.
          if (waitsSaid.has(wait.id)) continue;
          waitsSaid.add(wait.id);
          note(`· ${wait.task.ref} ${wholeTitle(wait.task.title)}: ${wordsOf(wait)}: \`ordewell checkpoint ${wait.task.ref} approve|reject [reason]\` answers it.\n`);
          continue;
        }
        if (wait.task) {
          refs.set(wait.task.id, wait.task.ref);
          titles.set(wait.task.id, wait.task.title);
        }
        // A checkpoint has its own line, with the question; the other waits on a person are said once each.
        if (!wait.task || waitsSaid.has(wait.id)) continue;
        if (wait.kind === 'on-hold') {
          waitsSaid.add(wait.id);
          note(`· On hold: ${wait.task.ref} ${wholeTitle(wait.task.title)}: ${wordsOf(wait).replace(/^On hold: /, '')}: ${releasing(wait, bare(wait.task.ref))} releases it and what needs it.${whoReleases(level)}\n`);
          continue;
        }
        if (wait.kind === 'by-hand') {
          waitsSaid.add(wait.id);
          note(`· Yours to do: ${wait.task.ref} ${wholeTitle(wait.task.title)}: a manual task: ${releasing(wait, bare(wait.task.ref))} releases it and what needs it. Nobody does it unattended: it waits until you do.\n`);
          continue;
        }
        const own = OWN_WAIT_LABEL[wait.kind];
        if (own) {
          waitsSaid.add(wait.id);
          // Only the inbox adds a resolver task; `ordewell continue` answers a refused landing and a pause as the inbox does.
          note(`· ${own}: ${wait.task.ref} ${wholeTitle(wait.task.title)}: ${wordsOf(wait)}: \`ordewell tui\`, then \`/inbox\`, answers it${continuing(wait, bare(wait.task.ref))} ${releasing(wait, bare(wait.task.ref))} releases it and what needs it.${whoAnswers(level)}\n`);
          continue;
        }
        if (wait.kind !== 'input' && wait.kind !== 'approval') continue;
        waitsSaid.add(wait.id);
        const what = wait.kind === 'input' ? 'Waiting for input' : 'Waiting for approval';
        note(`· ${what}: ${wait.task.ref} ${wholeTitle(wait.task.title)}: ${wordsOf(wait)}: \`ordewell tui\`, then \`/open ${bare(wait.task.ref)}\`, answers it.${whoAnswers(level)}\n`);
      }
      noteEscalations(event.escalations);
    }
    if (event.type === 'status_update' && event.tasks) {
      printStatus(event.tasks);
      // Said once per pause: the run waits on a merge only the user makes (ADR-0020).
      const paused = event.runMerge?.paused === true;
      if (paused && !pausedAtGate) note('· Paused for Merge all: `ordewell merge` merges what has landed, and the waiting tasks start.\n');
      pausedAtGate = paused;
    }
    if (event.type === 'review_needed') {
      say('\nPlan needs your sign-off: `ordewell run` to continue.');
    }
    if (event.type === 'execution_complete') {
      const summary = event.summary;
      const skipped = summary.skipped ? `, ${summary.skipped} skipped` : '';
      // The summary's `failed` counts the cut tasks, and the exit code goes by it.
      const cut = [...taskStates.values()].filter(isInterrupted).length;
      say(
        `\nDone. ${summary.completed || 0} completed, ${Math.max(0, (summary.failed || 0) - cut)} failed, ${cut > 0 ? `${cut} interrupted, ` : ''}${summary.blocked ?? (summary.total - (summary.completed || 0) - (summary.failed || 0))} blocked${skipped}.`,
      );
      // The stream goes on to `run_concluded`, which at Act follows the turn this waits for.
      if (level === 'act') note('· The run ended: waiting for the supervisor\'s closing turn, which may continue it.\n');
      ended = summary;
      awaitingClose = level === 'act';
      rearm();
    }
    if (event.type === 'run_concluded') {
      stopBound();
      concluded = event.summary;
      if (event.supervisorHeld) note(`· The supervisor could not take its closing turn: ${event.supervisorHeld}.\n`);
    }
    if (event.type === 'execution_stopped') {
      stopBound();
      say('\nExecution stopped.');
    }
    if (event.type === 'notice') above(() => console.error(`· ${inset(sanitize(headlessSignedOut(event.message)))}`));
    if (event.type === 'isolation_blocked') {
      blocked = event.message;
      fromLastCommit = event.fromLastCommit === true;
      noteBlocked();
    }
    if (event.type === 'isolation_handoff') {
      const n = event.landed.length;
      const where = isRepoGroup(event) ? ` in ${event.repos.map((r) => r.path).join(', ')}` : '';
      say(`\nRun finished on ${handoffBranchName(event)}${where}: ${n} task${n === 1 ? '' : 's'} landed.`);
      if (isRepoGroup(event)) for (const line of repoResultLines(event)) say(`  ${line}`);
      if (event.deferredTo === 'supervisor') say('  The supervisor may merge it.');
      say('  `ordewell merge [review|discard|cleanup]` to land it.');
    }
    if (event.type === 'isolation_merge' && event.trigger?.kind === 'run_end' && event.result.outcome === 'merged' && !event.result.nothing) {
      say('\nRun finished, and merged into your branch automatically.');
    }
  }, settleReady);

  const streamFailed = (err: unknown): never => {
    console.error(`Execution stream error: ${(err as Error).message}`);
    process.exit(1);
  };
  void stream.catch(settleReady);
  await streamReady.catch(streamFailed);
  await start(above);
  // The stream outlives a block, which has no completion coming; the choice
  // below opens the next one, and that ends this.
  const outcome = await Promise.race([stream, blockedSeen, overdue, waitsOnPerson, standsOnLimit]).catch(streamFailed);
  clearTimeout(closingBound);
  clearTimeout(standsCheck);
  clearInterval(limitAsked);
  clearTimeout(limitCheck);
  if (outcome === 'limit' && awaitingClose && ended) {
    api.endExecutionStream(sessionId);
    process.stderr.write('· The supervisor\'s closing turn waits for a usage limit: the run is no longer followed, and its tasks\' outcomes stand as they ended.\n');
    return { outcome: 'ended', summary: ended };
  }
  if (outcome === 'limit' && limited) {
    const limit = limited;
    // A subplanner cut by a Stop stays stopped (ADR-0081), so Resume run leaves it: it is continued by its number.
    const stopped = [...taskStates.values()].flatMap((task) => (task.type === 'delegated' && task.status === 'in_progress' ? [bare(refOf(task.id))] : []));
    api.endExecutionStream(sessionId);
    // The planner's turn first, or it would go again at the reset with nobody following.
    await api.cancelPlannerResend(sessionId).catch(() => undefined);
    await api.stopExecution(sessionId);
    for (const { runner, resetsAt } of limit.runners) process.stderr.write(`· ${sanitize(runnerLabel(runner))}'s usage limit is used up${resetWords(resetsAt)}.\n`);
    process.stderr.write('· The run was stopped, since nothing in it could go on before that. What its tasks did is kept: `ordewell resume-run` goes on from there, where `ordewell run` would start a paused task over.\n');
    for (const ref of stopped) process.stderr.write(`· Subplanner #${ref} was stopped too: \`ordewell continue ${ref} "<message>"\` carries it on.\n`);
    return { outcome: 'limit', limit, stopped };
  }
  if (outcome === 'waits') {
    api.endExecutionStream(sessionId);
    const waits = unanswered();
    for (const wait of waits) note(`· Waits on a person: ${wait.task?.ref ?? ''} ${wholeTitle(wait.task?.title ?? '')}: ${wordsOf(wait)}.\n`);
    process.stderr.write('· The run waits on a person, and stays as it is in the daemon: nothing was answered, stopped or skipped. `ordewell status` shows where it stands.\n');
    return { outcome: 'waits', waits };
  }
  if (outcome === 'overdue') {
    api.endExecutionStream(sessionId);
    process.stderr.write('· The supervisor\'s closing turn did not conclude in time: the run is no longer followed, and its tasks\' outcomes stand as they ended. `ordewell status` shows where it stands.\n');
    return { outcome: 'ended', summary: ended };
  }
  if (outcome === 'lost') {
    console.error('Lost the connection to the daemon: the run is no longer being followed, but the daemon may still be running it. `ordewell status` shows where it stands.');
    process.exit(1);
  }

  if (blocked === null) return { outcome: 'ended', summary: concluded };

  // The daemon parked the start and will hold it until it hears a choice, and a
  // parked start swallows a re-run — so without a choice, release it.
  const cannot = onBlocked === 'last-commit' && !fromLastCommit;
  if (!onBlocked || cannot) {
    await api.stopExecution(sessionId);
    console.error(blocked);
    if (cannot) console.error('This run cannot start from your last commit: a repository here has no commit yet, one nested inside yours has uncommitted changes, or the daemon is older than this command.');
    const first = fromLastCommit ? 'Re-run with `--from-last-commit` to leave your edits as they are and start without them' : 'Commit or stash your changes and run again';
    console.error(`Nothing was started. ${first}, or use \`--without-isolation\` to run on top of them in your working tree this once.`);
    process.exit(1);
  }
  const go = {
    'last-commit': () => api.continueFromLastCommit(sessionId),
    shared: () => api.continueWithoutIsolation(sessionId),
  }[onBlocked];
  return followRun(api, sessionId, go, { ...options, onBlocked: undefined }, level, tasks);
}

/**
 * Each script task's body as `ordewell plan` shows it, printed before `run`
 * hands the plan over: `executePlan` approves every waiting task, at any
 * depth (ADR-0035), so a headless user reads what they are approving before it
 * can run.
 */
function printScriptBodies(tasks: readonly Task[], print: (line: string) => void): void {
  for (const { task: t, label } of walkPlan(tasks)) {
    if (t.type !== 'script' || t.status === 'completed' || t.status === 'skipped') continue;
    print(`  Script #${label} "${wholeTitle(t.title)}":`);
    for (const line of scriptBodyLines(t, '        ')) print(line);
  }
}

export async function handleRun(subArgs: string[], injectedApi?: ApiClient): Promise<void> {
  refuseBareWord('run', subArgs);
  const sessionId = resolveSessionId(subArgs);
  const workspace = workspaceOf(subArgs);
  const api = await connect(subArgs, injectedApi);

  let tasks: Task[];
  try {
    tasks = allTasksOf((await api.getSession(sessionId, workspace)).plan as unknown as Record<string, unknown>);
  } catch (err) {
    console.error(`Failed to read the plan: ${(err as Error).message}`);
    process.exit(1);
  }
  const json = hasFlag(subArgs, '--json');
  printScriptBodies(tasks, json ? console.error : console.log);

  console.error(`Executing plan...`);
  // A script may still pass it: the run starts on the same commit, and the edits stay in the folder.
  const stash = hasFlag(subArgs, '--stash');
  if (stash) console.error('`--stash` no longer stashes: it is `--from-last-commit` now, which leaves your edits where they are.');
  const onBlocked = stash || hasFlag(subArgs, '--from-last-commit') ? 'last-commit'
    : hasFlag(subArgs, '--without-isolation') ? 'shared' : undefined;
  await followExecution(api, sessionId, async (above) => {
    try {
      const started = await api.executePlan(sessionId);
      if (started.message) above(() => console.error(started.message));
    } catch (err) {
      console.error(`Failed to start execution: ${(err as Error).message}`);
      process.exit(1);
    }
  }, { onBlocked, unattended: hasFlag(subArgs, '--unattended'), stopOnLimit: hasFlag(subArgs, '--stop-on-limit'), json }, tasks);
}
