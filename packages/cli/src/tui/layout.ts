import { uiText, controlledFrom } from '@ordewell/core';
import { taskServedModel } from './accountLimits';
import { firstGrapheme, nextBoundary, pad, palette, previousBoundary, sanitize, style, visible, truncate, width, wrap, wrapLines, type WrapLine } from './ansi';
import { cursorInLines, type CursorPosition } from './editor';
import { assignmentFlagText, checkpointCardLines, conversationLength, conversationTail, subplannerCardLines, tokenLine } from './blocks';
import { bodyMode, chatEditorRoomFor, chatPaneWidth, planPaneWidth, stackRows, type BodyMode, type PaneRect } from './geometry';
import { listedNow, listingContext, slashCommandTable, type ListingContext, type SlashCategory } from './slash';
import { continuesTask, taskUnderWay, findTask, isTaskRunning, newestRemovable, sendNowTarget, planPaneOpen, plannerInFlight, questionAbove, queuedTarget, refFor, rootFrame, scriptTaskView, runnerSignInLine, signedOutWithWayIn, viewOnly, waitingApproval, waitingCheckpoint, type ApprovalRequestView, type Focus, type ModelView, type PickerExplain, type RunnerView, type TaskView, type TuiState, draftStarted, onStartScreen, startExamples, leftToPersonBelow } from './state';
import { filterLabel, filterOf, planView, PLAN_VIEW_INPUTS, selectedPlanRow, type Fold, type PlanRow, type TaskPlanRow } from './planView';
import { inRow, listRowWords, planRowWords, subRowWords, type RowWords } from './planRowWords';
import { runnerRowChoice } from './runnerChoice';
import { AGENT_DEFAULT_MODEL, AGENT_SIGN_IN_NOTE, agentInstallRoutes, DETECTING_AGENTS, DETECTING_AGENTS_DETAIL, SUPERVISOR_LEVEL_LABEL, TERMINAL_UI_COMMANDS, describeUnusedPlanningKey, isCliProvider, NO_PLANNER_MODEL, type DecisionRecordEntry, type DiscoveredModel, onMachine } from '@ordewell/core';
import { closedTag, RECORD_EMPTY, recordView } from '../decisionRecordView';
import { modesForTask } from './taskAssignment';
import { DEFAULT_EFFORT, plannerEffortItems } from './reducers/pickers';
import { cliVersion } from '../version';
import { pulseActivity } from './plannerPulse';
import { plannerNamesOr } from '../runnerNames';
import { PLAN_KEYS, TASK_EDITOR_KEYS, planFooterHints, planKeysByGroup } from './planKeys';
import { plannerRefusalOf } from '../plannerModelSwitch';
import { accountLimitsText, attachingLabel, contextMeterText, accountLimitsOf, assignedRunnerOf, describeIsolationPreview, elapsedSince, spendCount, scriptTaskText, taskPlacement, getProviderMeta, isApiProvider, blockedByLabel, handoffPeekParts, holdLabel, redoneByLabel, waitWords, skippedLabel, hasHiddenDetail, loopRowParts, needsYou, planProgressCount, PLAN_FILTER_EMPTY, resumeTime, runnerForProvider, taskLogHeaderView, taskActivity, taskRowView, taskStatusKind, taskStatusLabel, tasksTotalText, type ApprovalBlock, type DisplayBlock, type QueuedTaskMessage, type TaskLogHeaderTask, type TaskLogHeaderView, type TaskRowLoop, type TaskRowView, type LoopCheckState, type TaskStatusKind, lastGoalFacts } from '@ordewell/core';

/**
 * What each pane's content actually is, and therefore how far it can scroll.
 *
 * `geometry.ts` exists because the reducer and the renderer both needed the
 * pane *widths* and their copies drifted. The same thing happened one level up:
 * the renderer clamped scrolling to the lines it had just built, while the
 * reducer grew the offset against an estimate — or against no bound at all — so
 * every notch past the real end was absorbed silently and the pane read as
 * frozen until the offset fell back under the bound.
 *
 * The line counts live here so both callers ask the same question. `render.ts`
 * keeps the chrome, the fitting, the pane join and the painting; the reducer
 * imports only the bounds. Nothing here touches state or emits anything.
 */

/** The status row — the one row of chrome the composer and footer do not account for. */
const CHROME_ROWS = 1;

// ── Chrome extents ───────────────────────────────────────────────────────────

/**
 * The most draft text the composer wraps and paints around the caret. The
 * transcript caps a block at 32KB for the same reason, but the composer is
 * repainted on every keystroke and `wrapLines` cannot cache a draft that
 * changes, so its cap is smaller. The window follows the caret rather than
 * showing the head: a pasted log leaves the caret at its end, and typing there
 * must not happen off screen.
 */
const COMPOSER_WINDOW_CHARS = 8 * 1024;

/** The empty rows the composer carries above and below its text, on the grey band. */
export const COMPOSER_BAND_ROWS = 2;

/** The part of the draft the composer actually wraps, paints and reports hiding. */
export interface ComposerView {
  /** The shown slice of the draft. */
  text: string;
  /** Where `text` starts in the draft. */
  base: number;
  /** Wrapped lines of `text`; their `start` offsets are relative to `text`. */
  lines: WrapLine[];
  hiddenBefore: number;
  hiddenAfter: number;
}

/**
 * The chat input's visible window — the wrapped lines around the caret that
 * the composer paints — or `null` when the editor is blurred and therefore
 * always exactly one row (a literal newline would otherwise push every row
 * below it down one line).
 */
export function composerView(state: TuiState): ComposerView | null {
  const active = state.focus === 'chat' && !state.overlay;
  // A script's log is output only (ADR-0035), and an ended plan is read only: there is no composer to draw.
  if (!active || scriptTaskView(state) || viewOnly(state)) return null;

  const { text, cursor } = state.editor;
  const room = chatEditorRoomFor(state, true);
  const start = text.length <= COMPOSER_WINDOW_CHARS
    ? 0
    : Math.max(0, Math.min(text.length - COMPOSER_WINDOW_CHARS, cursor - Math.floor(COMPOSER_WINDOW_CHARS / 2)));
  // Back up to the start of a grapheme rather than cutting a joined cluster.
  const before = previousBoundary(text, start);
  const windowBase = nextBoundary(text, before) > start ? before : start;
  const shown = text.slice(windowBase, windowBase + COMPOSER_WINDOW_CHARS);
  const all = wrapLines(shown, room);
  const cursorLine = cursorInLines(all, Math.max(0, cursor - windowBase), shown.length).line;
  // A short terminal keeps half its rows for the transcript and chrome: the
  // caret's own line is always inside this window, so typing stays visible.
  const cap = Math.max(1, Math.min(all.length, Math.floor(state.rows / 2) - COMPOSER_BAND_ROWS));
  const from = Math.max(0, Math.min(all.length - cap, cursorLine - Math.floor(cap / 2)));
  const first = all[from].start;
  const end = from + cap < all.length ? all[from + cap].start : shown.length;
  const visible = shown.slice(first, end);
  return {
    text: visible,
    base: windowBase + first,
    lines: all.slice(from, from + cap).map((line) => ({ ...line, start: line.start - first })),
    hiddenBefore: windowBase + first,
    hiddenAfter: text.length - (windowBase + end),
  };
}

/**
 * Every row the composer takes: its text rows plus the band rows around them.
 * The renderer paints this many and `bodyRows` reserves this many, which is
 * what keeps the frame at exactly `state.rows` lines.
 */
export function composerRows(state: TuiState): number {
  return (composerView(state)?.lines.length ?? 1) + COMPOSER_BAND_ROWS;
}

/**
 * The footer's key hints, unpainted. Kept next to the body extents because the
 * footer's height is what is left over for the body. The plan pane names only
 * the keys that fit the selected task and leaves the rest to the `?` sheet, so
 * it stays one row and the task list keeps the room.
 */
export function footerHints(state: TuiState): string[] {
  const on = selectedPlanRow(state);
  const selected = on?.kind === 'task' ? on.task : undefined;
  // A planning turn in flight owns ESC ahead of whatever the pane would
  // otherwise bind it to. What ESC does there depends on what is waiting: the
  // newest queued prompt it takes back into an empty composer (or drops beside
  // a draft), otherwise the first press arms the stop and the second commits
  // it — so the hint names the state the key is actually in.
  // The arm itself is not named here: its cue is the status row's red line, and
  // a second one in the footer would say the same thing twice and change the
  // footer's height the moment the arm appeared.
  // The task view owns Esc while it is open, so the planner's turn-queue hint
  // would name a key behaviour that is not in force.
  // A subplanner's turn has no stop: what is held for it has its own hint below.
  const planning = plannerInFlight(state) && !state.taskView && !state.child;
  // Revealed subtask rows keep Esc for themselves, so the planner's hint would be untrue.
  const held = state.queuedPrompts.length > 0 || state.sharedQueue.length > 0;
  // Esc takes back only what this terminal queued; another client's is ctrl-r's.
  const takes = state.queuedPrompts.length > 0 || state.sharedQueue.some((p) => p.own);
  const escHint = !planning || planPaneOpen(state) ? null
    : takes ? state.editor.text.trim() ? uiText('esc drop newest') : uiText('esc take back newest')
    : uiText('esc ×2 stop planning');
  // Send now is the composer's key, so it is named only where the composer
  // owns it: the chat pane, with a turn in flight.
  // A running task's chat names it as the planner chat does, in the same words
  // and place, whatever the composer holds (ADR-0023 F1): the header's line is
  // cut at the width, so it is no place for the one key a person looks for.
  // Not at a checkpoint, where a message is refused and enter replies.
  const tv = state.taskView;
  const script = scriptTaskView(state);
  const viewed = tv ? findTask(state.tasks, tv.taskId) : undefined;
  const taskTurn = !!tv && !script && !state.child && tv.view.working && !continuesTask(viewed)
    && !(viewed?.status === 'awaiting_user' && viewed.awaitingReason === 'checkpoint');
  // A subplanner's turn has no interrupt (ADR-0055 D3), so its log offers no ctrl-s.
  const taskForces = taskTurn && viewed?.type !== 'delegated';
  // The queue goes with it, so the hint says so while there is one.
  const sendNowHint = (planning && held) || (taskForces && newestRemovable(tv) >= 0) ? uiText('ctrl-s send all now')
    : planning || taskForces ? uiText('ctrl-s send now')
    : taskTurn ? uiText('enter sends at its next step')
    : null;
  // Below the root, a held message is what Esc takes before it goes up a plan.
  const childHolds = !!state.child && !tv && state.queuedPrompts.length > 0;
  const stopRunnerHint = runnerStoppable(state) ? uiText('ctrl-x stop runner') : null;
  // The same choices the card lists, kept in reach while the question scrolls
  // away. A tool request waiting ahead answers first, and its card says how.
  const readOnly = viewOnly(state);
  const asked = !readOnly && (tv ? !script && waitingCheckpoint(findTask(state.tasks, tv.taskId)) && !waitingApproval(tv) : questionAbove(state));
  const checkpointHints = asked ? [uiText('enter reply'), 'ctrl-y approve', 'ctrl-g reject'] : [];

  if (state.focus === 'plan') {
    // `expandedTaskId` alone only means subtask rows are revealed — the editor
    // hints belong to `taskEditor`, or a browsing parent would claim its keys
    // type into a prompt draft that isn't actually open.
    if (state.taskEditor) {
      return [uiText('type to edit prompt'), uiText('pgup/pgdn scroll'), uiText('alt-enter newline'), uiText('enter save'), uiText('esc cancel')];
    }
    if (state.cursorLost) return [...(escHint ? [escHint] : []), uiText('up/down pick a task'), PLAN_KEYS.filter.hint, PLAN_KEYS.keys.hint, PLAN_KEYS.chat.hint];
    if (state.child) return [...(planPaneOpen(state) ? [] : [uiText('esc back')]), ...planFooterHints(selected, rootFrame(state).status === 'executing', viewOnly(state) ? 'ended' : 'live', on)];
    return [...(escHint ? [escHint] : []), ...planFooterHints(selected, state.status === 'executing', undefined, on)];
  }
  // The detail-all toggle names the direction it will go, like `m done` does.
  // Shown only once the conversation holds something it can expand: the
  // welcome alone must keep the footer to one row, or a short terminal
  // gives up a row of the welcome.
  const detailHint = hasHiddenDetail(state.taskView ? state.taskView.view.blocks : state.conversation.blocks)
    ? [state.detailAll ? uiText('ctrl-o collapse all') : uiText('ctrl-o expand all')]
    : [];
  return [
    readOnly ? 'read-only' : '/help',
    ...checkpointHints,
    ...(stopRunnerHint ? [stopRunnerHint] : []),
    startExamples(state).length > 0 && !draftStarted(state) ? uiText('tab example') : uiText('tab plan'),
    ...detailHint,
    // A task view names its own Esc, in its header.
    ...(childHolds ? [uiText('esc takes back the newest'), uiText('ctrl-s sends all now')] : state.child && !tv ? [uiText('esc back')] : []),
    ...(escHint ? [escHint] : []),
    ...(sendNowHint ? [sendNowHint] : []),
    uiText('ctrl-c quit'),
  ];
}

/**
 * The queue's bubbles, one bubble per prompt, in queue order. Not part of the
 * conversation view: a prompt joins it only once it is sent. Esc takes the
 * newest — back into an empty composer, or dropped beside a draft — and ctrl-s
 * sends them all, glued, so the keys are named once, on the newest row.
 */
export function queuedPromptRows(state: TuiState, cols: number): string[] {
  // The daemon's queue first: what is held here is newer, and not sent to it yet.
  const rows = [...state.sharedQueue, ...state.queuedPrompts.map(({ text }) => ({ text, own: true }))];
  const newest = rows.length - 1;
  const takeBack = (own: boolean): string => (!own ? ' · ctrl-r removes' : state.editor.text.trim() ? ' · esc drops' : ' · esc takes back');
  return rows.flatMap(({ text, own }, i) => queuedBubble(text, i === newest ? [' · queued', takeBack(own), ' · ctrl-s sends all now'] : [' · queued'], cols));
}

/**
 * The files on the planner composer, one row each, oldest first, under what
 * is queued: they go with the next message sent, so they sit nearest it.
 * Backspace on an empty draft takes the newest, so the key is named there.
 */
export function composerFileRows(state: TuiState, cols: number): string[] {
  if (state.child || state.composerFiles.length === 0) return [];
  const newest = state.composerFiles.length - 1;
  return state.composerFiles.map((file, i) => {
    const size = file.width !== undefined && file.height !== undefined ? ` ${file.width}×${file.height}` : '';
    const row = `+ ${sanitize(file.name)} · ${file.kind}${size}`;
    return style.grey(truncate(`${row}${i === newest ? hintAfter(row, [' · backspace removes'], cols) : ''}`, cols));
  });
}

/** The columns a queued row's marker (or its continuation indent) takes before the text. */
const MARKER_LEAD = 2;

/** Fewer columns than this left after the text cannot say what a hint is, so none is drawn. */
const MIN_HINT_COLS = 10;

/** Columns of text a row keeps before its hint is given up rather than squeeze the text. */
const MIN_TEXT_COLS = 12;

/**
 * A queued row's hint: as many of its parts (the state first, then each key)
 * as fit whole in the columns its text left, else the state cut to them.
 * Never the text that gives way.
 */
function hintAfter(text: string, parts: string[], cols: number): string {
  const left = cols - width(text);
  if (left < MIN_HINT_COLS) return '';
  for (let n = parts.length; n > 0; n--) {
    const tag = parts.slice(0, n).join('');
    if (width(tag) <= left) return tag;
  }
  return truncate(parts[0] ?? '', left);
}

/**
 * The columns to wrap a queued message's text to under a marker of `lead`
 * columns. The hint is reserved only while it leaves room to read the text:
 * the keys go first, then the state, and a narrow pane still wraps under the
 * marker's own two columns — or every full-width row would lose its tail to
 * `truncate`.
 */
function queuedRoom(lead: string, parts: string[], cols: number): number {
  for (const tag of [parts.join(''), parts[0] ?? '']) {
    if (cols - width(`${lead}${tag}`) >= MIN_TEXT_COLS) return cols - width(`${lead}${tag}`);
  }
  return Math.max(1, cols - MARKER_LEAD);
}

/** One queued prompt wrapped under a dimmed marker, its hint on its first row. */
function queuedBubble(text: string, parts: string[], cols: number): string[] {
  return wrap(text, queuedRoom('◇  ', parts, cols)).map((line, i) => i === 0
    ? `${style.grey(`◇ ${line}`)}${hintAfter(`◇ ${line}`, parts, cols)}`
    : truncate(style.grey(`  ${line}`), cols));
}

/**
 * The task view's pending messages, one bubble each, in queue order, each
 * with its state (ADR-0023): queued — not with the runner yet, removable;
 * waiting for the current step — handed over, the runner reads it at its next
 * step; sending now — forced, until it is delivered. Esc takes the newest
 * removable one back and ctrl-s, with the composer empty, sends every queued
 * one at once, as the planner chat's queue does, so only the newest names
 * them. With none removable, ctrl-s hurries a handed-over one instead, which
 * then names it. A message picked with ctrl-n/ctrl-p is highlighted and names ctrl-r.
 */
export function taskQueuedRows(state: TuiState, cols: number): string[] {
  const tv = state.taskView;
  if (!tv) return [];
  const target = queuedTarget(tv);
  const keys: QueuedTaskKeys = {
    picked: tv.queuedIndex === null ? -1 : target,
    newest: state.child ? -1 : newestRemovable(tv),
    sends: !state.editor.text.trim(),
    target: sendNowTarget(tv),
  };
  return tv.view.queued.flatMap((message, i) => queuedTaskBubble(message, i, i === target, keys, cols));
}

/** Which rows name which keys: the picked one ctrl-r, the newest removable one Esc and ctrl-s, a handed-over `target` ctrl-s. */
interface QueuedTaskKeys { picked: number; newest: number; sends: boolean; target: number }

function queuedTaskParts({ handedOver, forced }: QueuedTaskMessage, i: number, keys: QueuedTaskKeys): string[] {
  if (forced) return [' · sending now…'];
  if (handedOver) return [' · waiting for the current step', ...(keys.sends && i === keys.target ? [' · ctrl-s sends now'] : [])];
  const newest = i === keys.newest ? [' · esc takes back', ...(keys.sends ? [' · ctrl-s sends all now'] : [])] : [];
  return [' · queued', ...newest, ...(i === keys.picked ? [' · ctrl-r removes'] : [])];
}

function queuedTaskBubble(message: QueuedTaskMessage, i: number, target: boolean, keys: QueuedTaskKeys, cols: number): string[] {
  const { text } = message;
  const marker = target ? style.accent('❯') : style.grey('◇');
  const parts = queuedTaskParts(message, i, keys);
  return wrap(text, queuedRoom('❯ ◇  ', parts, cols)).map((line, i) => i === 0
    ? `${marker} ${target ? style.bold(line) : line}${style.grey(hintAfter(`◇ ${line}`, parts, cols))}`
    : truncate(`  ${line}`, cols));
}

/**
 * The task as the opened log's header reads it: the store's facts plus the
 * silence only this surface tracks. The daemon's count of runner requests
 * waiting for an answer is passed beside it.
 */
function logHeaderTask(task: TaskView | undefined): TaskLogHeaderTask {
  return {
    status: task?.status ?? '',
    ...(task ? { type: task.type } : {}),
    ...(task?.awaitingReason ? { awaitingReason: task.awaitingReason } : {}),
    ...(task?.skipReason !== undefined ? { skipReason: task.skipReason } : {}),
    resumeAt: task?.resumeAt ?? null,
    idleSince: task?.idleSince ?? null,
    continuable: task?.continuable === true,
    ...(task?.isolation?.state === 'conflict' && task.isolation.repairWaits ? { repairWaits: task.isolation.repairWaits } : {}),
    attemptUsage: task?.attemptUsage ?? [],
  };
}

/** What core says the opened task's log header shows: one reading for both surfaces (ADR-0018, V1). */
function logHeader(state: TuiState, tv: NonNullable<TuiState['taskView']>): TaskLogHeaderView {
  const task = findTask(state.tasks, tv.taskId);
  return taskLogHeaderView(logHeaderTask(task), tv, task?.awaitingApproval ?? 0, tv.attempt);
}

/** The task view's two pinned rows: the accent bar, and the keys it owns. */
function taskHeaderLines(state: TuiState, tv: NonNullable<TuiState['taskView']>, cols: number): string[] {
  const task = findTask(state.tasks, tv.taskId);
  const header = logHeader(state, tv);
  const parts = [
    `→ Task ${task ? refFor(state, task).slice(1) : '?'}`,
    task?.title ?? '(task removed)',
    (task && assignedRunnerOf(task)) ?? '',
    task ? inRow(header.state.label) : '',
    header.resumes ? inRow(header.resumes) : '',
  ].filter(Boolean);
  // Nobody answers a child's tool request: its allowlist does (ADR-0056 M8).
  const approval = state.child ? undefined : waitingApproval(tv);
  // Esc takes queued messages back before it leaves, whatever else the view waits on.
  const takesBack = !state.child && !scriptTaskView(state) && newestRemovable(tv) >= 0;
  // A script's log is read-only output (ADR-0035): no runner, queue or send keys.
  const hint = scriptTaskView(state)
    ? [uiText('read-only output'), uiText('esc back')]
    : state.child
      ? childTaskKeys(state, task)
    : approval
      ? ['ctrl-y allow', ...(approval.allowForTask ? [uiText('ctrl-t allow for task')] : []), uiText('ctrl-g deny (composer text is the note)')]
      : waitingCheckpoint(task)
        ? [uiText('enter reply'), 'ctrl-y approve', 'ctrl-g reject', uiText('ctrl-x stop runner')]
        : header.resumes
          ? ['ctrl-x don\'t resume']
          : [...(runnerStoppable(state) ? [uiText('ctrl-x stop runner')] : []), uiText('ctrl-r remove queued')];
  if (approval && waitingCheckpoint(task)) hint.push('then the checkpoint');
  const index = tv.attempts.indexOf(tv.attempt);
  if (tv.attempts.length > 1) hint.push(`alt←/→ attempt ${index >= 0 ? index + 1 : 1}/${tv.attempts.length}`);
  // Send now is the footer's to name, where the planner chat names its own.
  hint.push(takesBack ? 'esc takes back the newest' : uiText('esc back'));
  return [
    style.accent(truncate(parts.join(' · '), cols)),
    tv.notice ? style.red(truncate(tv.notice, cols)) : style.grey(truncate(hint.join(' · '), cols)),
  ];
}

/**
 * The standing arm of the in-flight turn's stop. Painted red at the paint site
 * and shown on the status row — always exactly one line, so appearing and
 * expiring never changes the body's height the way a footer hint would.
 */
export function stopHint(state: TuiState): string {
  return plannerInFlight(state) && state.stopArmed ? uiText('Press Esc again to stop') : '';
}

/** The frame counter wraps at a multiple of the spinner's ten frames, so the animation skips no beat at the wrap. */
export const SPINNER_CYCLE = 40;

/**
 * Whether ctrl-x in the open task view stops a runner that is working: the
 * `Working…` condition, minus a runner request waiting for an answer, which
 * has its own keys. A paused or finished task has no turn to stop.
 */
export function runnerStoppable(state: TuiState): boolean {
  const tv = state.taskView;
  const activity = chatActivity(state);
  // A quiet runner is still a live one: stopping it is what its row is for.
  // Below the root there is no route to one (ADR-0056 M8).
  if (!tv || state.child || !(activity?.busy || activity?.quiet)) return false;
  // A script runs no model: there is no turn to interrupt (ADR-0035).
  if (scriptTaskView(state)) return false;
  const task = findTask(state.tasks, tv.taskId);
  return !task?.awaitingApproval && !waitingApproval(tv);
}

/** What the status row says about the selected chat: `busy` is the one that animates. */
export interface ChatActivity {
  label: string;
  busy: boolean;
  /** A running task whose runner has gone quiet: a static marker, not the spinner. */
  quiet?: true;
  /** When the turn behind the label began (ISO), for the time at the end of the line; none when its log did not say (#81). */
  since?: string;
}

/** Whether a spinner on screen moves with the tick: a running task's plan row, or the status row's. */
export function animating(state: TuiState): boolean {
  return state.tasks.some((t) => taskStatusKind(t) === 'running') || !!chatActivity(state)?.busy;
}

/** The elapsed time the status row would end on at `now`, which a quiet runner's line keeps counting; '' when it has none to show. */
export function activityTime(state: TuiState, now: number): string {
  return elapsedSince(chatActivity(state)?.since, now);
}

/**
 * The status row relates to the chat on screen and to nothing else, never the
 * run. Mostly it names the state of the chat itself, since what the planner or
 * a runner is doing is already in that chat; the exception is a planner turn
 * running long, whose call in flight or silence it names with its time. A
 * subtask has no attempt of its own: it runs inside its parent's, so its view
 * follows it.
 */
export function chatActivity(state: TuiState): ChatActivity | null {
  const tv = state.taskView;
  if (!tv) {
    if (state.status === 'starting') return { label: uiText('Starting the plan…'), busy: true };
    if (!plannerInFlight(state)) return null;
    const activity = state.plannerDetecting ? DETECTING_AGENTS : state.planner === 'condensing' ? 'Condensing…' : state.planner === 'compacting' ? 'Compacting…' : state.planner === 'awaiting' ? 'Waiting for the planner…' : 'Planning…';
    // A compaction or a wait for the planner opens no turn of its own.
    const since = state.turnGate.open !== null ? state.turnGate.openedAt : undefined;
    // A call in flight or a silence names itself, beside the turn's time: a turn stuck on one reads as just that.
    const pulse = activity === 'Planning…' && state.turnGate.open !== null ? pulseActivity(state.plannerPulse, state.conversation, since, state.now) : null;
    if (pulse) return { ...pulse, busy: true };
    const label = uiText(activity);
    return since ? { label, busy: true, since } : { label, busy: true };
  }
  const own = findTask(state.tasks, tv.taskId);
  const task = state.tasks.find((t) => t.subtasks?.some((s) => s.id === tv.taskId)) ?? own;
  if (!task) return null;
  // Nothing has been sent to a runner whose tools have not connected, so it is not working yet (ADR-0025).
  const attaching = attachingLabel(task);
  if (attaching) return { label: `${attaching}…`, busy: true };
  if (isTaskRunning(task) || (own && isTaskRunning(own))) {
    // A subtask runs inside its parent's attempt, whose facts the row follows.
    const running = isTaskRunning(task) ? task : own;
    // An earlier attempt is browsed, not run: what its log left open ended with it.
    const archived = tv.attempts.length > 0 && tv.attempt < Math.max(...tv.attempts);
    const activity = running && taskActivity({ ...tv.view, archived }, running);
    if (!activity) return null;
    return activity.busy ? activity : { ...activity, quiet: true };
  }
  const retrying = task.awaitingReason === 'turn-failed';
  const at = task.status === 'awaiting_user' && (task.awaitingReason === 'usage-limit' || retrying) && task.resumeAt ? new Date(task.resumeAt) : null;
  if (at && !Number.isNaN(at.getTime())) return { label: retrying ? `turn failed · retrying ${resumeTime(at)}` : `paused · resumes ${resumeTime(at)}`, busy: false };
  return null;
}

/** What holds the whole run, longest wording first: it is starting, or it waits on a merge alone (ADR-0020). */
function runHold(state: Pick<TuiState, 'status' | 'run' | 'runMerge' | 'child'>): string[] {
  if (state.status === 'starting') return ['starting…', 'starting'];
  const onMerge = (state.run.escalations ?? []).every((wait) => wait.kind === 'merge-gate' || wait.kind === 'merge-all');
  return state.runMerge?.paused && !state.child && onMerge ? [uiText('paused for Merge all: /merge'), uiText('paused · /merge'), uiText('merge paused')] : [];
}

/**
 * What the run as a whole is waiting on, longest wording first: the run is not
 * the selected chat's business, but it must stay visible whichever chat is. The
 * plan pane's title takes the longest one that fits its width.
 */
export function runHints(state: Pick<TuiState, 'status' | 'run' | 'runMerge' | 'child'>): string[] {
  const hold = runHold(state);
  // A plan below the root has questions its subplanner answers: only those it left are the person's.
  const waiting = state.child ? state.child.entry.leftToPerson?.length ?? 0 : needsYou(state.run.escalations)?.count ?? 0;
  if (hold.length > 0 || waiting === 0) return hold;
  return [`${waiting} ${waiting === 1 ? 'needs' : 'need'} you`, `${waiting} waiting`];
}

/** What holds the run, for the status row where no plan pane says it. The count is {@link inboxHint}'s, which stands beside it. */
export const runHint = (state: TuiState): string => runHold(state)[0] ?? '';

/** The status row's count of what waits on the person (ADR-0053); nothing while the list is empty. */
export function inboxHint(state: TuiState): string {
  const waiting = needsYou(rootFrame(state).run.escalations)?.count ?? 0;
  return waiting > 0 ? uiText('{waiting} waiting: /inbox', { waiting }) : '';
}

export function packHints(hints: string[], cols: number): string[] {
  const lines: string[] = [];
  let current = '';
  for (const hint of hints) {
    const next = current ? `${current} · ${hint}` : hint;
    if (current && next.length > cols) {
      lines.push(current);
      current = hint;
    } else {
      current = next;
    }
  }
  lines.push(current);
  return lines;
}

/**
 * Rows the body gets once the chrome has taken its share — the number the
 * renderer fits each pane to, and therefore the number every scroll bound is
 * measured against.
 */
export function bodyRows(state: TuiState): number {
  const footer = packHints(footerHints(state), state.cols).length;
  return Math.max(0, state.rows - CHROME_ROWS - composerRows(state) - footer);
}

// ── Chat body ────────────────────────────────────────────────────────────────

interface ChatBodyMemo {
  blocks: readonly DisplayBlock[];
  cols: number;
  detailAll: boolean;
  answering: ApprovalBlock | undefined;
  /** The transcript's last lines, from block `from` on. */
  lines: string[];
  from: number;
}

// The transcript is the single most expensive thing to render, but a spinner
// tick, a `status_update` flood or the user scrolling the plan pane never
// touch it — and core's conversation view hands back the same `blocks` array
// for anything that changes nothing. Memoising the lines on that reference
// lets those renders skip straight to re-fitting the cached body, which is
// what stops arrow-key scrolling on a task from lagging while a six-task plan
// runs. A single last-seen entry is all that can be reused, which is why the
// reducer asks for its scroll bound at the same width the renderer will paint
// at: the two of them share the one entry instead of evicting each other's.
//
// Only the tail is laid out, as far back as someone asked for: the viewport
// and the scrollback in use. A long session's older blocks are drawn when the
// reader scrolls to them, so the first paint after attaching costs what the
// screen shows, not what the session ever said.
let chatBodyMemo: ChatBodyMemo | null = null;

/** The transcript's last `want` lines, or all of it when it has fewer; `complete` when nothing is left above them. */
function chatBody(blocks: readonly DisplayBlock[], cols: number, detailAll: boolean, answering: ApprovalBlock | undefined, want: number): { lines: string[]; complete: boolean } {
  let memo = chatBodyMemo;
  if (!memo || memo.blocks !== blocks || memo.cols !== cols || memo.detailAll !== detailAll || memo.answering !== answering) {
    const { lines, from } = conversationTail(blocks, blocks.length, cols, detailAll, want, answering);
    memo = { blocks, cols, detailAll, answering, lines, from };
  } else if (memo.lines.length < want && memo.from > 0) {
    // Scrolled further back than anyone had: draw the blocks above, and keep what was drawn.
    const above = conversationTail(blocks, memo.from, cols, detailAll, want - memo.lines.length, answering);
    memo = { ...memo, lines: [...above.lines, ...memo.lines], from: above.from };
  }
  chatBodyMemo = memo;
  return { lines: memo.lines, complete: memo.from === 0 };
}

/** The transcript's chat-pane lines: all of them, or the last `want` of them where it has more. */
export function chatBodyLines(blocks: readonly DisplayBlock[], cols: number, detailAll: boolean, answering?: ApprovalBlock, want = Infinity): string[] {
  return chatBody(blocks, cols, detailAll, answering, want).lines;
}

/**
 * The chat pane's content, the edge it hangs off, and how far back it can be
 * scrolled. `maxScroll` is the whole point: it is the exact number of lines
 * that exist above the viewport, so an offset clamped to it can never sit in a
 * dead zone the renderer will silently ignore — counted, in a transcript longer
 * than the scrollback in use, only as far as `CHAT_LOOKAHEAD` past the
 * viewport, which is further than any one scroll moves it.
 */
export interface ChatLayout {
  /** The content's last lines: all of it when `complete`, else at least the viewport, the scroll and the lookahead. */
  lines: string[];
  complete: boolean;
  /** Rows pinned above the scrolling lines, which no scrolling moves. Empty for the planner chat. */
  header: string[];
  /** Rows pinned under the scrolling lines, which no scrolling moves. */
  footer: string[];
  anchor: 'top' | 'bottom';
  maxScroll: number;
}

/**
 * Lines laid out past the top of the viewport beyond what the scroll uses, at
 * the least: a page key moves a viewport less than its height and a wheel
 * notch a few lines, so a scroll bound measured this far ahead, or a pane's
 * height where that is more, clamps every one of them as the whole
 * transcript's would.
 */
const CHAT_LOOKAHEAD = 200;

/** Everything of the chat pane but the transcript's own lines, which `chatBody` lays out. */
interface ChatParts {
  blocks: readonly DisplayBlock[];
  answering: ApprovalBlock | undefined;
  /** The welcome, while it heads the transcript; laid out only when the content is wanted whole. */
  welcome: (() => string[]) | null;
  /** Lines under the transcript's blocks: what is not the runner's log, then the queued prompts. */
  under: string[];
  /** Whether anything at all of the transcript (blocks, or the lines under them that belong to it) is drawn. */
  said: boolean;
  header: string[];
  footer: string[];
  space: number;
}

/**
 * *On <host>*, pinned over the chat of a TUI connected over ssh (ADR-0084 M5),
 * so what every key acts on is never off screen. A pane of one row keeps it
 * for the conversation.
 */
function remoteHeaderLines(state: TuiState, rows: number, cols: number): string[] {
  if (!state.remoteHost || rows <= 1) return [];
  const on = onMachine(state.remoteHost, state.workspace);
  const folder = truncate(` · ${sanitize(state.workspace)}`, Math.max(0, cols - width(on)));
  return [`${style.bold(style.brand(truncate(on, cols)))}${style.grey(folder)}`];
}

/**
 * *Controlled from <machine> · N connected*, pinned over the chat of the machine
 * doing the work (ADR-0084 M9), which alone is told who else is connected.
 */
function presenceHeaderLines(state: TuiState, rows: number, cols: number): string[] {
  const controlled = controlledFrom(state.presence[state.sessionId ?? ''] ?? []);
  if (!controlled || rows <= 1) return [];
  const said = truncate(sanitize(controlled), cols);
  return [`${style.bold(style.brand(said))}${style.grey(truncate(' · /remote', Math.max(0, cols - width(said))))}`];
}

function chatParts(state: TuiState, rows: number, cols: number): ChatParts {
  const tv = state.taskView;
  // The task view draws the runner's own blocks; the planner chat draws the
  // conversation's. Both go through the same core view, so they paint alike.
  const blocks = tv ? tv.view.blocks : state.conversation.blocks;
  // The welcome (logo, setup, hints) heads the transcript for the whole
  // planning conversation and only goes once a plan exists — from then on the
  // plan pane owns the screen and the chat column is too narrow for it.
  const welcome = !tv && state.tasks.length === 0 && !state.child;
  // Not a block of the runner's log, so it stays out of the memoised body.
  const checkpoint = tv && !viewOnly(state) ? waitingCheckpoint(findTask(state.tasks, tv.taskId)) : undefined;
  // Only the root's route carries a raise (ADR-0056 M5).
  const card = tv && checkpoint ? checkpointCardLines(findTask(state.tasks, tv.taskId)?.order ?? 0, checkpoint, cols, waitingApproval(tv) !== undefined, !state.child && findTask(state.tasks, tv.taskId)?.type === 'delegated') : [];
  const above = tv ? null : questionAbove(state);
  const asked = above ? subplannerCardLines(above.question, cols, !state.child?.parent.child) : [];
  // Every block but a usage one draws at least a line, so whether the
  // transcript is empty is known without laying any of it out.
  const drawsAny = blocks.some((block) => block.type !== 'usage');
  const reading = state.child?.reading && !drawsAny ? [style.grey(uiText('Reading this plan…'))] : [];
  // The queued prompts paint as part of the tail, newest last — they are the
  // turns that have not gone out yet, and they travel where a sent message
  // would have appeared. A task's queue is its own, taken back one at a time.
  const bubbles = tv ? taskQueuedRows(state, cols) : [...queuedPromptRows(state, cols), ...composerFileRows(state, cols)];
  const taskHeader = [...remoteHeaderLines(state, rows, cols), ...presenceHeaderLines(state, rows, cols), ...childHeaderLines(state, rows, cols), ...(tv ? taskHeaderLines(state, tv, cols) : [])];
  // The usage rows are the session's (or the opened task's), not lines of the
  // transcript: they keep the pane's bottom rows while everything above them
  // scrolls — unless the pane is a single row, which belongs to the conversation.
  // The pause and resend rows name commands of a whole session, which a child does not take.
  const usage = rows <= 1 ? [] : tv ? taskUsageFooter(state, tv, cols) : [...(state.child ? [] : [...plannerPauseRow(state, cols), ...plannerResendRow(state, cols)]), ...tokenRow(state, blocks, cols)];
  // The per-model rows are the expendable part: they yield to the transcript
  // so a short pane never trades its last conversation row for a breakdown.
  const footer = usage.slice(0, Math.max(1, rows - taskHeader.length - 1));
  return {
    blocks,
    answering: tv ? waitingApproval(tv) : undefined,
    welcome: welcome ? () => welcomeLines(state, rows, cols) : null,
    under: [...reading, ...card, ...asked, ...(bubbles.length > 0 ? ['', ...bubbles] : [])],
    said: drawsAny || reading.length + card.length + asked.length > 0,
    header: taskHeader,
    footer,
    space: Math.max(0, rows - taskHeader.length - footer.length),
  };
}

/** The welcome and the blank line under it, as they head the content. */
const welcomeHead = (parts: ChatParts): string[] => {
  if (!parts.welcome) return [];
  const welcome = parts.welcome();
  return parts.said ? [...welcome, ''] : welcome;
};

/**
 * `fill` is how many of the content's last lines to lay out at least; by
 * default the viewport, the scroll in use and `CHAT_LOOKAHEAD`, and
 * `Infinity` for all of it.
 */
export function chatLayout(state: TuiState, rows: number, cols: number, fill?: number): ChatLayout {
  return chatLayoutOf(state, chatParts(state, rows, cols), rows, cols, fill);
}

function chatLayoutOf(state: TuiState, parts: ChatParts, rows: number, cols: number, fill?: number): ChatLayout {
  const { under, space } = parts;
  const want = fill ?? state.scroll + space + Math.max(CHAT_LOOKAHEAD, rows);
  const body = chatBody(parts.blocks, cols, state.detailAll, parts.answering, Math.max(0, want - under.length));
  const lines = body.complete ? [...welcomeHead(parts), ...body.lines, ...under] : [...body.lines, ...under];
  // Content that fits hangs off the top so the welcome does not jump when the
  // first message lands; once it overflows the newest lines win the pane.
  return { lines, complete: body.complete, header: parts.header, footer: parts.footer, anchor: lines.length > space ? 'bottom' : 'top', maxScroll: Math.max(0, lines.length - space) };
}

interface ChatMeasure {
  state: TuiState;
  rows: number;
  cols: number;
  parts: ChatParts;
  layout: ChatLayout;
}

/** The chat pane at the size it is about to be painted. */
function chatMeasure(state: TuiState): ChatMeasure {
  const { chat } = bodyPanes(state);
  const parts = chatParts(state, chat.rows, chat.cols);
  return { state, rows: chat.rows, cols: chat.cols, parts, layout: chatLayoutOf(state, parts, chat.rows, chat.cols) };
}

/**
 * How many lines the content grew by, exactly, with only the blocks that
 * changed laid out. Core hands back the same object for every block an input
 * did not touch, so the blocks both share from the start draw the same lines
 * in each; the last of them is counted again, since the blank line under a
 * block depends on the one after it.
 */
function contentGrowth(was: ChatMeasure, now: ChatMeasure): number {
  const a = was.parts;
  const b = now.parts;
  if (was.cols !== now.cols || was.state.detailAll !== now.state.detailAll || a.answering !== b.answering) {
    const whole = (m: ChatMeasure): number => chatLayoutOf(m.state, m.parts, m.rows, m.cols, Infinity).lines.length;
    return whole(now) - whole(was);
  }
  const shared = Math.min(a.blocks.length, b.blocks.length);
  let same = 0;
  while (same < shared && a.blocks[same] === b.blocks[same]) same += 1;
  const from = Math.max(0, same - 1);
  const drawn = (blocks: readonly DisplayBlock[]): number => conversationLength(blocks, from, now.cols, now.state.detailAll, b.answering);
  return (welcomeHead(b).length - welcomeHead(a).length) + (drawn(b.blocks) - drawn(a.blocks)) + (b.under.length - a.under.length);
}

/**
 * How far `chatScrollMax` moved from `before` to `after`, as if both were
 * measured whole: what a reader scrolled back is held by while lines arrive
 * below. The content's length is known where its layout is complete, and an
 * incomplete one overflows its pane by definition, so the bound of each
 * follows from the growth without laying out what neither screen shows.
 */
export function chatScrollGrowth(before: TuiState, after: TuiState): number {
  const was = chatMeasure(before);
  const now = chatMeasure(after);
  const grown = contentGrowth(was, now);
  const known = was.layout.complete ? was.layout.lines.length : now.layout.complete ? now.layout.lines.length - grown : null;
  if (known === null) return grown - now.parts.space + was.parts.space;
  return Math.max(0, known + grown - now.parts.space) - Math.max(0, known - was.parts.space);
}

/** The widest a plan's name gets in the path, so a long goal leaves room for the plans under it. */
const PATH_CRUMB_COLS = 24;

/** The plans from the root down to the viewed one, the oldest giving way first, with the viewed plan's state always in view. */
function childPathLine(state: TuiState, cols: number): string {
  const crumbs: string[] = [];
  for (let frame = state; frame.child; frame = frame.child.parent) crumbs.unshift(frame.child.entry.title);
  crumbs.unshift(rootFrame(state).goal ?? 'Plan');
  const names = crumbs.map((name) => truncate(sanitize(name).replace(/\s+/g, ' ').trim(), PATH_CRUMB_COLS));
  const mark = '↳ ';
  const end = ` · ${state.child?.entry.state ?? ''}`;
  const room = Math.max(1, cols - width(mark) - width(end));
  let path = names.join(' › ');
  while (width(path) > room && names.length > 1) {
    names.shift();
    path = `… › ${names.join(' › ')}`;
  }
  return style.accent(`${mark}${truncate(path, room)}${end}`);
}

/**
 * What a plan below the root pins over its transcript: where it is, and anything
 * that changes what can be done here. Only the plan above can continue an ended
 * child, and only the root's route does, so that is all that is ever offered.
 */
function childHeaderLines(state: TuiState, rows: number, cols: number): string[] {
  const { child } = state;
  if (!child) return [];
  const path = childPathLine(state, cols);
  if (child.lost) return [path, style.yellow(truncate(uiText('Reconnecting to this plan…'), cols))];
  if (child.entry.state === 'ended') {
    const task = child.entry.taskId && !child.parent.child ? findTask(child.parent.tasks, child.entry.taskId) : undefined;
    const tokens = childTokens(state);
    const next = task?.continuable ? uiText(' esc, then l continues it.') : '';
    // What can be done here comes first, so it outlasts what was spent where both do not fit.
    const said = `Ended: read-only.${next}`;
    const whole = tokens ? uiText('{said} {spendCount} tokens spent.', { said, spendCount: spendCount(tokens.spent, tokens.estimated) }) : said;
    return [path, style.grey(width(whole) <= cols ? whole : truncate(said, cols))];
  }
  if (child.entry.refused) return [path, style.yellow(truncate(sanitize(child.entry.refused).replace(/\s+/g, ' ').trim(), cols))];
  // A log on screen has header rows of its own, and a pane this short is the conversation's.
  const standing = state.taskView || rows < 8 ? '' : childStanding(state, cols);
  return standing ? [path, style.grey(standing)] : [path];
}

/** What everything under the viewed plan spent and what is left, by the plan above, which hears of every change; else as last read. */
function childTokens(state: TuiState): { spent: number; left: number; estimated?: true } | undefined {
  const { child } = state;
  if (!child?.row?.tokens) return undefined;
  const live = child.entry.taskId ? findTask(child.parent.tasks, child.entry.taskId)?.delegation?.tokens : undefined;
  return live ? { spent: Math.max(child.row.tokens.spent, live.budget - live.left), left: live.left, ...(live.estimated ? { estimated: true } : {}) } : child.row.tokens;
}

/** Its spend and its wait on one line, the spend giving way first. */
function childStanding(state: TuiState, cols: number): string {
  const { child } = state;
  if (!child?.row) return '';
  const tokens = childTokens(state);
  // The wait was read in one state: in another, it is over or not known yet.
  const left = (child.entry.leftToPerson ?? []).flatMap((id) => findTask(state.tasks, id) ?? []).map((task) => refFor(state, task));
  const waits = left.length > 0 ? `waits for you: ${left.join(', ')}` : child.row.waitsFor && child.row.state === child.entry.state ? `waits for ${sanitize(child.row.waitsFor).replace(/\s+/g, ' ').trim()}` : '';
  const said = (spend: string): string => [spend, waits].filter(Boolean).join(' · ');
  if (!tokens) return truncate(waits, cols);
  const whole = said(uiText('{spendCount} tokens spent, {spendCount2} left', { spendCount: spendCount(tokens.spent, tokens.estimated), spendCount2: spendCount(tokens.left, tokens.estimated) }));
  return width(whole) <= cols ? whole : truncate(said(uiText('{spendCount} tokens left', { spendCount: spendCount(tokens.left, tokens.estimated) })), cols);
}

/** A child's runner takes messages and an answer: its stop and queue keys have no route. */
function childTaskKeys(state: TuiState, task: TaskView | undefined): string[] {
  if (viewOnly(state)) return ['read-only'];
  if (waitingCheckpoint(task)) return [uiText('enter reply'), 'ctrl-y approve', 'ctrl-g reject'];
  return taskUnderWay(task) ? [uiText('enter messages its runner')] : [uiText('not running: ask its subplanner to go on with it')];
}

/** The planner turn waiting on its usage limit, pinned beside the usage rows so it stays in view as the chat scrolls. */
function plannerResendRow(state: TuiState, cols: number): string[] {
  const { plannerResend } = state;
  const at = plannerResend ? new Date(plannerResend.at) : null;
  if (!plannerResend || !at || Number.isNaN(at.getTime())) return [];
  const whose = plannerResend.runner ? `${plannerResend.runner}'s` : "the planner's";
  return [style.yellow(truncate(`⏸ Resending at ${resumeTime(at)}, once ${whose} usage limit resets · /resend cancel keeps it for your next message`, cols))];
}

/** The planner paused on its context, pinned beside the usage rows; not while a turn runs, which a retry is. */
function plannerPauseRow(state: TuiState, cols: number): string[] {
  const { plannerPause } = state;
  if (!plannerPause || plannerInFlight(state)) return [];
  return [style.yellow(truncate(`⏸ Planner paused: its context does not fit ${plannerPause.model}'s window · /compact retry attempts recovery · /stop drops the turn`, cols))];
}

const tokenRow = (state: TuiState, blocks: readonly DisplayBlock[], cols: number): string[] => {
  const runner = runnerForProvider(state.plannerProvider);
  const limits = accountLimitsOf(state.accountLimits, runner ?? undefined, state.orchestratorModel);
  const line = tokenLine(blocks, cols, limits);
  return line ? [line] : [];
};

/**
 * The opened task's usage, as core's log header words it: its whole spend
 * across every attempt, with the meter of the latest. On a past attempt that
 * attempt's own numbers come first, the task total under them. An attempt with
 * no ledger of its own — a log saved before logs and ledgers shared one number
 * — has the log's own last usage block there instead, and still the task total.
 */
function taskUsageFooter(state: TuiState, tv: NonNullable<TuiState['taskView']>, cols: number): string[] {
  const task = findTask(state.tasks, tv.taskId);
  const limits = accountLimitsOf(state.accountLimits, task && assignedRunnerOf(task), task && taskServedModel(state, task))
    .map(accountLimitsText).filter(Boolean).join(' · ');
  const rows = logHeader(state, tv).usage;
  const text = rows.map((row, index) => {
    if (!limits || index !== rows.length - 1) return row.text;
    const context = contextMeterText(row.contextFill);
    return context ? row.text.replace(context, `${context} · ${limits}`) : `${limits} · ${row.text}`;
  });
  if (text.length === 0 && limits) text.push(limits);
  return text.map((row) => style.grey(truncate(sanitize(row).replace(/\n/g, ' '), cols)));
}

/**
 * Where the body's panes are, measured: the one answer the renderer and every
 * reducer take their sizes from, so a pane is never painted at one height and
 * scrolled at another.
 *
 * Side by side the panes share the body's rows. Stacked they share its columns,
 * and the rows are divided by what each pane has to say — which is why this
 * lives with the content layouts rather than in `geometry.ts`, whose widths need
 * no content. `plan` is `null` only while there is no plan; a stacked plan that
 * the body has no room for is a rect of zero rows.
 */
export interface BodyPanes {
  mode: BodyMode;
  chat: PaneRect;
  plan: PaneRect | null;
}

/** Transcript rows below the task view's pinned header that keep a stacked chat worth looking at. */
const STACKED_CHAT_BODY_MIN = 2;
/** The plan's header, the line under it, and one task row. */
const STACKED_PLAN_MIN = 3;
const UNBOUNDED = Number.MAX_SAFE_INTEGER;

export function bodyPanes(state: TuiState): BodyPanes {
  const mode = bodyMode(state);
  const rows = bodyRows(state);
  const chatCols = chatPaneWidth(state);
  if (mode === 'chat') return { mode, chat: { row: 1, col: 1, rows, cols: chatCols }, plan: null };

  const planCols = planPaneWidth(state);
  if (mode === 'side') {
    return { mode, chat: { row: 1, col: 1, rows, cols: chatCols }, plan: { row: 1, col: chatCols + 2, rows, cols: planCols } };
  }

  // Measured with no row limit, so the answer is what each pane would fill, not
  // what it was last handed.
  // Past the body's height the chat's needs all split the same way, so no more of it is laid out.
  const chat = chatLayout(state, UNBOUNDED, chatCols, rows + 1);
  const split = stackRows(rows, {
    chat: chat.header.length + chat.lines.length + chat.footer.length,
    chatMin: chat.header.length + STACKED_CHAT_BODY_MIN,
    plan: planLayout(state, UNBOUNDED, planCols).lines.length,
    planMin: STACKED_PLAN_MIN,
  }, state.focus);
  return {
    mode,
    chat: { row: 1, col: 1, rows: split.chat, cols: chatCols },
    plan: { row: 1 + split.chat, col: 1, rows: split.plan, cols: planCols },
  };
}

/** The pane a screen row falls in, or `null` for the chrome under the body. Only a stacked body is split by row. */
export function stackedPaneAtRow(panes: BodyPanes, row: number): Focus | null {
  if (panes.mode !== 'stacked' || !panes.plan) return null;
  if (row >= panes.chat.row && row < panes.chat.row + panes.chat.rows) return 'chat';
  return row >= panes.plan.row && row < panes.plan.row + panes.plan.rows ? 'plan' : null;
}

/**
 * The screen cells a selection pinned to `pane` may cover, inclusive and
 * 1-based: the rows it can span, the columns a body row takes, and the columns
 * a chrome row takes. Side by side the panes share rows, so columns alone keep
 * a copy from splicing them; stacked they share columns, so rows do — a drag
 * out of the transcript stops at its last row instead of picking up the plan's
 * first. With no plan to pin to, a `'plan'` gets the chat's area rather than an
 * empty one.
 */
export interface SelectionArea {
  firstRow: number;
  lastRow: number;
  /** The pane's columns, taken by the rows in `bodyFirstRow`..`bodyLastRow`. */
  firstCol: number;
  lastCol: number;
  /** The rows of the range that are a pane's own body; every other row is chrome. */
  bodyFirstRow: number;
  bodyLastRow: number;
  /** The frame's columns, taken by a chrome row. */
  frameFirstCol: number;
  frameLastCol: number;
}

/**
 * `from` is the row the press landed on, which decides whether the drag is a
 * pane's or the chrome's — the composer, its grey band and the rows below are
 * drawn across the whole frame, so a selection covering them takes every
 * column. Stacked the two never mix: the rows between a pane and the chrome
 * belong to its neighbour.
 */
export function selectionArea(state: TuiState, pane: Focus, from: number, panes: BodyPanes = bodyPanes(state)): SelectionArea {
  const rect = pane === 'plan' && panes.plan ? panes.plan : panes.chat;
  const bodyLast = bodyRows(state);
  const chromeFirst = bodyLast + 1;
  const firstCol = rect.col;
  const lastCol = rect.col + rect.cols - 1;
  if (panes.mode === 'stacked') {
    if (from >= chromeFirst) {
      // A stacked pane's rows are the only ones that may be mixed with its
      // neighbour's, and those of the body are not: the press landed under
      // them, so nothing of either pane is in reach.
      return {
        firstRow: chromeFirst, lastRow: state.rows, firstCol, lastCol,
        bodyFirstRow: chromeFirst, bodyLastRow: bodyLast,
        frameFirstCol: 1, frameLastCol: state.cols,
      };
    }
    const lastPaneRow = Math.max(rect.row, rect.row + rect.rows - 1);
    return {
      firstRow: rect.row, lastRow: lastPaneRow, firstCol, lastCol,
      bodyFirstRow: rect.row, bodyLastRow: lastPaneRow,
      frameFirstCol: 1, frameLastCol: state.cols,
    };
  }
  // Side by side the pane's rows run all the way down, through the chrome: the
  // columns are what keep the two panes apart, so only rows past the body take
  // the whole frame.
  return {
    firstRow: 1, lastRow: state.rows, firstCol, lastCol,
    bodyFirstRow: 1, bodyLastRow: bodyLast,
    frameFirstCol: 1, frameLastCol: state.cols,
  };
}

/** The columns a selected row may take: its pane's, or the whole frame on the chrome. */
export function selectionColumns(area: SelectionArea, row: number): { firstCol: number; lastCol: number } {
  return row >= area.bodyFirstRow && row <= area.bodyLastRow
    ? { firstCol: area.firstCol, lastCol: area.lastCol }
    : { firstCol: area.frameFirstCol, lastCol: area.frameLastCol };
}

/**
 * How far back the chat pane can be scrolled at the size it is about to be
 * painted. Measured only as far as the lookahead past the scroll in use (see
 * `chatLayout`), which is all any one scroll is clamped by; `whole` lays out
 * the whole transcript for the exact figure.
 */
export function chatScrollMax(state: TuiState, whole = false): number {
  const { chat } = bodyPanes(state);
  return chatLayout(state, chat.rows, chat.cols, whole ? Infinity : undefined).maxScroll;
}

// ── Welcome ──────────────────────────────────────────────────────────────────

/**
 * The planner backend as the welcome should name it, and whether it can
 * actually run: a coding agent needs its CLI installed, a vendor needs a key.
 */
function plannerSetup(state: TuiState): { label: string; ready: boolean } {
  const provider = state.plannerProvider;
  const registration = getProviderMeta(provider);
  if (!registration) return { label: 'not set', ready: false };
  const runner = runnerForProvider(provider);
  const ready = runner
    ? state.runners.some((r) => r.id === runner && r.usable !== false)
    : isApiProvider(provider) && state.configuredProviders.includes(provider);
  return { label: registration.label, ready };
}

const setupKeyCols = (): number => Math.max(10, width(uiText('Autonomy')) + 2, width(uiText('Run')) + 2);
const SETUP_VALUE_COLS = 32;

/** The run settings (ADR-0030), the settings that let Ordewell act unasked drawn as a warning. */
function runSettingsValue(state: TuiState): string {
  // After a switch the previous session's values are not this one's; say
  // nothing rather than paint a guess until its own read lands.
  if (!state.runSettingsKnown) return style.grey('…');
  const { supervisorLevel, mergeAtGatesAutomatically, autorun, delegationTokens } = state.runSettings;
  const level = `supervisor ${SUPERVISOR_LEVEL_LABEL[supervisorLevel]}`;
  return [
    supervisorLevel === 'act' ? style.yellow(level) : level,
    `auto-merge ${mergeAtGatesAutomatically ? 'on' : 'off'}`,
    autorun ? style.yellow(uiText('autorun on')) : 'autorun off',
    ...(state.delegationOffered && delegationTokens > 0 ? [style.yellow(uiText('delegation on'))] : []),
  ].join(' · ');
}

/** The planner's effort as its picker labels it; empty when none is chosen or the model has no levels. */
function plannerEffortLabel(state: TuiState): string {
  const chosen = plannerEffortItems(state, state.plannerProvider, state.orchestratorModel, state.plannerEffort)
    .find((item) => item.selected && !item.disabled && item.id !== DEFAULT_EFFORT);
  return chosen?.label ?? '';
}

function setupRow(label: string, value: string, command: string, cols: number): string {
  const head = `  ${style.grey(pad(label, setupKeyCols()))}${value}`;
  if (!command) return truncate(head, cols - 1);
  // Padded rather than truncated to the value column: a long model id keeps its
  // name and pushes the command right, instead of being cut to fit a grid.
  const gap = ' '.repeat(Math.max(2, SETUP_VALUE_COLS - width(value)));
  return truncate(`${head}${gap}${style.grey(command)}`, cols - 1);
}

/**
 * The welcome's Runners row. A line too long for the pane wraps under its own
 * value rather than cutting a sign-in hint off, and an installed agent Ordewell
 * cannot use gets a grey line of its own with the reason.
 */
function runnersRows(value: string, unusable: readonly RunnerView[], cols: number): string[] {
  const room = Math.max(1, cols - 1 - 2 - setupKeyCols());
  const [first = '', ...more] = wrap(value, room);
  const indent = ' '.repeat(2 + setupKeyCols());
  return [
    setupRow('Runners', first, '/runners', cols),
    ...more.map((line) => `${indent}${line}`),
    ...unusable.flatMap((row) => wrap(style.grey(`${row.name}: ${row.reason ?? 'not usable'}`), room).map((line) => `${indent}${line}`)),
  ];
}

interface MarkCell { glyph: string; dot: boolean }

/** Dot bits of a braille cell, by [row][column] within its 2×4 grid. */
const BRAILLE_BITS = [[0x01, 0x08], [0x02, 0x10], [0x04, 0x20], [0x40, 0x80]];

/** Each 4-dot band of the grid as one row of braille cells. */
function brailleRows(grid: string[]): MarkCell[][] {
  const bands = Array.from({ length: grid.length / 4 }, (_, b) => grid.slice(b * 4, b * 4 + 4));
  return bands.map((band) => Array.from({ length: Math.ceil(band[0].length / 2) }, (_, cell) => {
    let bits = 0;
    let dot = false;
    band.forEach((line, r) => BRAILLE_BITS[r].forEach((bit, c) => {
      const mark = line[cell * 2 + c];
      if (mark === '#' || mark === 'o') bits |= bit;
      if (mark === 'o') dot = true;
    }));
    return { glyph: String.fromCodePoint(0x2800 + bits), dot };
  }));
}

/** Painted per frame, not at load: colour is only switched on or off once the terminal starts. */
const paintMark = (row: MarkCell[]): string => row.map(({ glyph, dot }) => dot ? style.brand(glyph) : glyph).join('');

const VERSION = cliVersion();

/** The version rides on the workspace row rather than costing the welcome a row of its own. */
function workspaceLine(workspace: string, cols: number): string {
  const versioned = VERSION === 'unknown' ? workspace : `${workspace} · v${VERSION}`;
  return style.grey(width(versioned) <= cols - 1 ? versioned : workspace);
}

/**
 * The full logo's icon, for a pane with room for it, on a braille dot grid:
 * strokes two dots thick that leave level and ease into
 * the trunk, which runs flush into the dot. The dot starts on a cell boundary
 * and fills its cells alone — a braille cell takes one colour, so a cell that
 * held both trunk and dot would paint one of them the other's colour. Its rows
 * run 4, 6, 8, 8 dots wide to read round. Only the top half is drawn.
 */
const BANNER_ICON_TOP_HALF = [
  '####..............................',
  '######............................',
  '....####..........................',
  '......###.........................',
  '.......####.......................',
  '.........###......................',
  '..........####....................',
  '............###...................',
  '.............###............oooo..',
  '..............####.........oooooo.',
  '................######....oooooooo',
  '##########################oooooooo',
];

const BANNER_ICON = brailleRows([...BANNER_ICON_TOP_HALF, ...[...BANNER_ICON_TOP_HALF].reverse()]);

/** The lowercase wordmark traced into braille cells, one string per icon row. */
const BANNER_WORD = [
  '                   ⢸⣿⡇                            ⢸⣿  ⣿⣿',
  ' ⣀⣤⣤⣤⣤⡀  ⣤⣤⢀⣤⡄ ⣀⣤⣤⣤⣸⣿⡇  ⣠⣤⣤⣤⣀ ⢠⣤⡄  ⣤⣤  ⣠⣤  ⣠⣤⣤⣤⣀  ⢸⣿  ⣿⣿',
  '⣰⣿⠏⠁⠈⢻⣿⡆ ⣿⣿⠟⠉⠁⣰⣿⠏⠉⠉⢻⣿⡇ ⣾⡟⠁ ⠙⣿⡆ ⣿⣧ ⢸⡿⣿⡄ ⣿⡏ ⣾⡿⠁ ⠙⣿⣆ ⢸⣿  ⣿⣿',
  '⣿⣿    ⣿⡇ ⣿⣿   ⣿⣿   ⢸⣿⡇⢸⣿⡿⠿⠿⠿⠿⠟ ⢸⣿⡀⣿⠇⢹⣇⢸⣿⠁ ⣿⡿⠿⠿⠿⠿⠿ ⢸⣿  ⣿⣿',
  '⠹⣿⣦⣀⣀⣼⣿⠃ ⣿⣿   ⠸⣿⣦⣀⣠⣾⣿⡇ ⢿⣷⣀⣀⣠⣶⠆  ⢿⣿⡿ ⠘⣿⣿⡏  ⢻⣷⣄⣀⣠⣶⠆ ⢸⣿  ⣿⣿',
  ' ⠈⠙⠛⠛⠉   ⠉⠉    ⠈⠙⠛⠋⠈⠉⠁  ⠉⠛⠛⠋⠁   ⠈⠉⠁  ⠉⠉    ⠉⠛⠛⠋⠁  ⠈⠉  ⠉⠉',
];

const BANNER_GAP = '  ';
/** Column where `well` begins in every wordmark row. */
const BANNER_WELL_COL = 30;

/** Only the dot and `well` take the accent, as in the logo. */
function bannerLines(): string[] {
  return BANNER_ICON.map((icon, i) => {
    const cells = [...BANNER_WORD[i]];
    const word = cells.slice(0, BANNER_WELL_COL).join('') + style.brand(cells.slice(BANNER_WELL_COL).join(''));
    return `${paintMark(icon)}${BANNER_GAP}${word}`;
  });
}

/** A wordmark's rows cut at `well`, kept as drawn for one line and trimmed flush left for two. */
interface Wordmark { line: Array<[string, string]>; orde: string[]; well: string[] }

function wordmark(rows: string[], wellCol: number): Wordmark {
  const line = rows.map((row): [string, string] => [[...row].slice(0, wellCol).join(''), [...row].slice(wellCol).join('').trimEnd()]);
  const indent = Math.min(...line.map(([, well]) => well.length - well.trimStart().length));
  return { line, orde: line.map(([orde]) => orde.trimEnd()), well: line.map(([, well]) => well.slice(indent)) };
}

const BANNER_WORDMARK = wordmark(BANNER_WORD, BANNER_WELL_COL);

const oneLine = ({ line }: Wordmark): string[] => line.map(([orde, well]) => orde + style.brand(well));
const twoLines = ({ orde, well }: Wordmark): string[] => [...orde, ...well.map((row) => style.brand(row))];

/**
 * The largest logo the pane has room for, with the whole welcome under it: the
 * full banner, then the wordmark alone on one line, then on two. A pane too
 * small for all three goes without — the Setup block matters more than the logo.
 */
function welcomeLogo(restRows: number, rows: number, cols: number): string[] {
  return [bannerLines(), oneLine(BANNER_WORDMARK), twoLines(BANNER_WORDMARK)]
    .find((lines) => lines.every((line) => width(line) <= cols - 1) && lines.length + restRows <= rows) ?? [];
}

const CHECKING_REPOSITORIES = uiText('Checking repositories…');

/**
 * What the welcome says about the repositories a run would isolate. The words
 * are core's shared notice, so the terminal and the editor cannot drift. A
 * ready group's note is dropped to keep the welcome compact; a dirty tree's
 * decision and a failure's reason are the parts a run is waiting on.
 */
function isolationPreviewLines(state: TuiState, cols: number): string[] {
  const room = Math.max(1, cols - 1);
  const head = style.bold('Repositories');
  const preview = state.isolationPreview;
  if (!preview) {
    // `undefined` is before the first read, `null` while one is in flight:
    // neither knows a repository, so neither may claim there is none.
    return [head, ...wrap(style.grey(CHECKING_REPOSITORIES), room), ''];
  }
  const notice = describeIsolationPreview(preview);
  const important = preview.status === 'dirty' || preview.status === 'failed';
  const summary = important ? style.yellow(notice.summary) : notice.summary;
  return [
    head,
    ...wrap(summary, room),
    ...notice.repos.flatMap((repo) => wrap(`  ${repo.name} · ${style.grey(repo.detail)}`, room)),
    ...(notice.shared ? wrap(style.grey(notice.shared), room) : []),
    ...(notice.note && important ? wrap(style.grey(notice.note), room) : []),
    '',
  ];
}

/**
 * One red alarm per signed-out agent, the active planner first so the row under
 * the workspace names what fixes the plan at hand. Each names its runner's
 * `/login <id>` or `/key-set`, since a named login leaves the planner alone.
 */
function signedOutPlannerLines(state: TuiState, cols: number): string[] {
  if (!state.plannerKnown || !state.runnersKnown) return [];
  const planned = runnerForProvider(state.plannerProvider);
  const flagged = state.runners.filter(signedOutWithWayIn);
  const active = flagged.find((row) => row.id === planned);
  const room = Math.max(1, cols - 1);
  return (active ? [active, ...flagged.filter((row) => row !== active)] : flagged)
    .flatMap((row) => wrap(style.red(runnerSignInLine(row) ?? ''), room));
}

/**
 * The planner's value in the Setup block: harness, model and effort. A planner
 * whose own agent says the user is signed out is painted red whole, the same
 * alarm its Runners row carries (ADR-0052); signed in, unknown or vendor stays
 * as it was.
 */
function plannerRowValue(state: TuiState, label: string): string {
  const alarm = state.runners.find((row) => row.id === runnerForProvider(state.plannerProvider));
  const paint = alarm && signedOutWithWayIn(alarm) ? style.red : (text: string) => text;
  const effort = plannerEffortLabel(state);
  // An agent with no model picked plans with its own default, a working
  // state, unless it has no model it can start; a vendor has no default.
  const runner = runnerForProvider(state.plannerProvider) ?? undefined;
  const refused = plannerRefusalOf(state.models, runner, state.orchestratorModel);
  const unpicked = runner && state.plannerErrors[runner] ? style.yellow(NO_PLANNER_MODEL.toLowerCase())
    : isCliProvider(state.plannerProvider) ? paint(AGENT_DEFAULT_MODEL) : style.yellow(uiText('no model'));
  const model = refused ? style.red(uiText('{orchestratorModel} (cannot plan)', { orchestratorModel: state.orchestratorModel })) : state.orchestratorModel
    ? paint(state.orchestratorModel)
    : unpicked;
  return [paint(label), model, ...(effort ? [paint(effort)] : [])].join(style.grey(' · '));
}

/**
 * The welcome's way on when nothing can plan: an agent's exact install command
 * and page, that it signs in on its own, `/refresh` to look again, and the key
 * route second, which `/key-set` carries on to the planner model.
 */
function noPlannerNotice(cols: number): string[] {
  const room = Math.max(1, cols - 1);
  const routes = agentInstallRoutes(process.platform === 'win32' ? 'windows' : 'posix');
  const labelCols = Math.max(...routes.map((route) => width(route.label))) + 2;
  // Wrapped under the label, never cut: a command shown with an ellipsis is
  // one nobody can run, and Codex's Windows installer is past 80 columns.
  const indent = ' '.repeat(2 + labelCols);
  const hanging = (text: string, lead: string): string[] =>
    wrap(text, Math.max(1, room - indent.length)).map((line, i) => `${i === 0 ? lead : indent}${line}`);
  return [
    ...wrap(style.yellow(uiText('No planner yet. Install a coding agent (no API key needed), then run /refresh:')), room),
    ...routes.flatMap((route) => [
      ...hanging(route.command, `  ${pad(route.label, labelCols)}`),
      ...hanging(style.grey(route.docs), indent),
    ]),
    ...wrap(style.grey(AGENT_SIGN_IN_NOTE), room),
    ...wrap(style.grey(uiText('Can plan once installed: {plannerNamesOr}.', { plannerNamesOr: plannerNamesOr() })), room),
    ...wrap(style.yellow(uiText('Or add an API key with /key-set.')), room),
    ...wrap(style.grey(uiText('Just looking? Watch a scripted run: `npx ordewell demo` in another terminal.')), room),
    '',
  ];
}

const OPEN_LAST = uiText('Enter to open');
const OPENING_LAST = 'Opening…';

/**
 * The last goal, how far it came and the key that opens it: on one line where
 * the goal still reads there, else the goal on its own and the rest below it.
 * The key's words go while something is typed, since Enter then sends that.
 */
function lastGoalLines(state: TuiState, cols: number): string[] {
  const last = onStartScreen(state) ? state.lastGoal : null;
  if (!last) return [];
  const room = Math.max(1, cols - 1);
  const goal = sanitize(last.goal) || 'untitled';
  const facts = lastGoalFacts(last);
  const typing = state.editor.text !== '' || state.composerFiles.length > 0;
  const open = (lead: string): string => (typing ? '' : style.grey(`${lead}${state.openingLast ? OPENING_LAST : OPEN_LAST}`));
  const label = style.bold(uiText('Last: '));
  const beside = room - width(`Last:  · ${facts} · ${OPEN_LAST}`);
  if (beside >= Math.min(width(goal), 24)) return [`${label}${truncate(goal, beside)} · ${facts}${open(' · ')}`, ''];
  const inline = width(`${facts} · ${OPEN_LAST}`) <= room;
  return [
    `${label}${truncate(goal, Math.max(1, room - 6))}`,
    ...(inline ? [`${facts}${open(' · ')}`] : [...wrap(facts, room), truncate(open(''), room)]),
    '',
  ];
}

/** Whether Enter opens the last goal: the line that says so is on screen, not scrolled away by what was said since. */
export function lastGoalOffered(state: TuiState): boolean {
  if (state.openingLast || state.editor.text !== '' || state.composerFiles.length > 0) return false;
  const { cols, parts, layout } = chatMeasure(state);
  const said = lastGoalLines(state, cols).at(-2);
  if (said === undefined) return false;
  const end = layout.lines.length - Math.min(state.scroll, layout.maxScroll);
  return layout.lines.slice(Math.max(0, end - parts.space), end).includes(said);
}

/**
 * The goals to try, in the `rows` left under the welcome: all of them, one
 * line that says how to get one, or nothing. Blank lines take their place once
 * the user types, so what is above stays where it was.
 */
function exampleLines(state: TuiState, rows: number, cols: number): string[] {
  const goals = startExamples(state);
  if (goals.length === 0) return [];
  const room = Math.max(1, cols - 1);
  const all = [
    '',
    ...wrap(style.grey(uiText('Or try one: Tab fills it in.')), room),
    ...goals.flatMap((goal) => wrap(goal, Math.max(1, room - 2)).map((line, i) => `${i === 0 && goal === state.editor.text ? '›' : ' '} ${line}`)),
  ];
  const short = ['', ...wrap(style.grey(uiText('Tab fills in an example goal.')), room)];
  const lines = [all, short].find((form) => form.length <= rows) ?? [];
  return draftStarted(state) ? lines.map(() => '') : lines;
}

/** `rows` is the pane the welcome is painted into. */
function welcomeLines(state: TuiState, rows: number, cols: number): string[] {
  const planner = plannerSetup(state);
  const enabledRunners = state.runners.filter((r) => r.enabled && r.usable !== false);
  const unusableRunners = state.runners.filter((r) => r.usable === false);
  const canPlan = planner.ready
    || state.runners.length > 0
    || state.configuredProviders.length > 0;

  // Both rows wait on the daemon's probe for coding agents, as its answers do.
  const detecting = !state.plannerKnown || !state.runnersKnown;
  // With nothing that can plan, the provider named is only the fallback, never
  // the user's choice: name none rather than one to set up.
  const plannerValue = detecting
    ? style.grey(DETECTING_AGENTS)
    : planner.ready
      ? plannerRowValue(state, planner.label)
      : !canPlan
        ? style.yellow(uiText('none yet'))
        : style.yellow(planner.label === 'not set' ? uiText('not set') : uiText('{label} (unavailable)', { label: planner.label }));

  const prompt = wrap(style.bold(uiText('Describe a goal to start planning.')), Math.max(1, cols - 1));
  // Only true while autorun is off (ADR-0030); with it on, the same spot warns
  // instead, and until the saved setting is known it says nothing rather than guess.
  const approvalText = !state.runSettingsKnown
    ? ''
    : state.runSettings.autorun
      ? style.yellow(uiText('Autorun is on. A plan starts as soon as the planner submits it. Change it in /settings.'))
      : style.grey(uiText('Nothing runs until you run the plan.'));
  const approval = approvalText ? wrap(approvalText, Math.max(1, cols - 1)) : [];
  const setup = [
    style.bold(uiText('Setup')),
    setupRow('Planner', plannerValue, '/planner', cols),
    ...runnersRows(
      detecting
        ? style.grey(DETECTING_AGENTS)
        : enabledRunners.length > 0
          // In words too, so it survives colour being off: colour alone says nothing there.
          ? enabledRunners.map((row) => {
            const { choice, status } = runnerRowChoice(row, true);
            if (choice.group !== 'blocked' || !status) return row.name;
            const label = choice.status === 'signed-out' ? status.replace(/^Signed out/, 'signed out') : status;
            return style.red(`${row.name} (${label})`);
          }).join(', ')
          : style.yellow(uiText('none enabled')),
      detecting ? [] : unusableRunners,
      cols,
    ),
    setupRow(uiText('Autonomy'), state.autonomous ? style.yellow('Full') : 'Guarded', '', cols),
    setupRow(uiText('Run'), runSettingsValue(state), '/settings', cols),
    '',
  ];
  // Only once nothing usable was found: a key reaches the welcome with the catalog, after the probe.
  // While the probe runs, the same spot says what it is doing: a cold first probe is slow.
  const notice = detecting
    ? [...wrap(style.grey(DETECTING_AGENTS_DETAIL), Math.max(1, cols - 1)), '']
    : canPlan || !state.providersKnown ? [] : noPlannerNotice(cols);
  // Once, here, and grey like the version notice: it explains a working state.
  const keyPassedOver = !detecting && planner.ready && state.unusedPlanningKey && isApiProvider(state.unusedPlanningKey)
    ? [...wrap(style.grey(describeUnusedPlanningKey(state.plannerProvider, state.unusedPlanningKey, TERMINAL_UI_COMMANDS.pickPlanner)), Math.max(1, cols - 1)), '']
    : [];
  const versionCheck = state.versionCheckNotice
    ? [...wrap(style.grey(state.versionCheckNotice), Math.max(1, cols - 1)), '']
    : [];
  const update = state.knownUpdate
    ? [...wrap(style.brand(`↑ ${state.knownUpdate.line}`), Math.max(1, cols - 1)), '']
    : [];
  const tail = [
    ...notice,
    ...keyPassedOver,
    ...versionCheck,
    ...update,
    workspaceLine(state.workspace, cols),
    ...signedOutPlannerLines(state, cols),
  ];

  const last = lastGoalLines(state, cols);
  const body = [...setup, ...isolationPreviewLines(state, cols), ...tail];
  const whole = ['', ...prompt, ...approval, '', ...last, ...body];
  // A pane too short for it all shows its end, so the last goal goes there, by the composer whose Enter opens it.
  const said = whole.length - 1 > rows && last.length > 0 ? ['', ...prompt, ...approval, '', ...body, ...last.slice(0, -1)] : whole;
  // The leading blank goes with a logo that does not fit.
  const logo = welcomeLogo(said.length, rows, cols);
  const top = logo.length > 0 ? [...logo, ...said] : said.slice(1);
  // Last and from what is left, so goals that arrive after the first paint move nothing above them.
  return [...top, ...exampleLines(state, rows - top.length, cols)];
}

// ── Plan pane ────────────────────────────────────────────────────────────────

export const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

const STATUS_PAINT: Record<TaskStatusKind, (text: string) => string> = {
  done: style.green,
  running: style.cyan,
  quiet: style.brand,
  failed: style.red,
  blocked: style.red,
  // Grey, not green: nothing of a skipped task landed.
  skipped: style.grey,
  awaiting: style.yellow,
  todo: (text) => text,
};

/** `quiet` is static — distinct from both the busy spinner and the awaiting '?'. */
const STATUS_ICON: Record<Exclude<TaskStatusKind, 'running'>, string> = {
  done: '✓',
  failed: '✗',
  blocked: '!',
  skipped: '»',
  awaiting: '?',
  quiet: '~',
  todo: '·',
};

/** The static glyph of a task whose runner has gone quiet, in the plan pane and on the status row. */
export const QUIET_MARK = STATUS_ICON.quiet;

/** A plan at work further down, which is only looked at now and then: it does not spin. */
const RUNNING_MARK = '●';

/** The marks of a plan under way, told apart by shape alone: what needs the person stands out of the column. */
const LIST_ICON: typeof STATUS_ICON = { ...STATUS_ICON, awaiting: '◆', todo: '○', blocked: '○' };

/** Inclusive indices into `PlanLayout.lines`. */
export interface LineSpan {
  start: number;
  end: number;
}

/**
 * The plan pane's content and the geometry the viewport is reasoned about in.
 * `lines[0]` is the header, which the pane pins — everything below it scrolls,
 * so at offset `n` the visible body is `lines[1 + n .. n + rows - 1]`.
 */
export interface PlanLayout {
  /** Shared by every caller that lays out the same plan (see the caches below): read only. */
  readonly lines: readonly string[];
  /** One span per plan row, in row order — rows are one to many lines tall. */
  readonly rowSpans: readonly LineSpan[];
  /** What the viewport must keep on screen: the open prompt's caret line, else the selected row. */
  anchor: LineSpan;
  /** Rows the pane is painted at, header included. */
  rows: number;
  maxScroll: number;
}

// ── Plan pane caches ──
//
// A frame used to lay out every row of the plan and then show the few that fit:
// at a few hundred tasks that was most of a core, five times a second, to paint
// rows that had not changed. The pane is a pure function of the state fields
// below and its width (ADR-0006), so it is cached on exactly those: the whole
// pane by their identity, and each row by what that row reads. A cache may
// change what a frame costs and nothing it shows.

/**
 * Every field of the state the plan pane reads. The layout below is typed to
 * see only these, so reading another one is a type error rather than a stale
 * frame: add it here and it joins the key.
 */
const PLAN_INPUTS = [
  ...PLAN_VIEW_INPUTS, 'taskDetail', 'selectedTask', 'cursorLost', 'focus', 'spinnerFrame', 'taskEditor', 'runners', 'allowlist', 'models',
  'modesByRunner', 'sessionId', 'status', 'runMerge',
] as const;
type PlanInputs = Pick<TuiState, (typeof PLAN_INPUTS)[number]>;

/** The clock as the pane reads it: how long a task has been quiet is said in minutes, so only a new one draws it again. */
const minuteOf = ({ now }: Pick<TuiState, 'now'>): number => Math.floor(now / 60_000);

/** The paint switches the pane's rows are written with: a test or a setting can flip them under the same state. */
const paintKey = (): string => `${+style.enabled}${+style.attributes}${+palette.truecolor}`;

/** The pane with no row count: its lines do not depend on how many of them fit. */
type PlanBody = Omit<PlanLayout, 'rows' | 'maxScroll'>;

interface BodyEntry {
  tasks: TuiState['tasks'];
  inputs: unknown[];
  cols: number;
  paint: string;
  body: PlanBody;
}

/**
 * The last few panes laid out. A key lays the pane out in the reducer, to keep
 * the selection in view, and again in the frame it paints; a stacked body
 * measures it once more to split the rows. All of them see the same inputs.
 */
const bodies: BodyEntry[] = [];
const BODIES_HELD = 3;

interface RowEntry {
  /** What the list says of a top-level task of a plan under way: made anew only when it may say something else. */
  entry: TaskPlanRow['entry'];
  grouped: boolean;
  /** For a quiet row only: the minute its silence was counted to. */
  minute: number | undefined;
  detail: boolean;
  fold: Fold;
  task: TaskView;
  parent: TaskView | null;
  /** The plan it was laid out in: its dependency and loop references are read off it. */
  tasks: TuiState['tasks'];
  context: unknown[];
  selected: boolean;
  /** The prompt editor, for the expanded row only: it is the one that draws it. */
  editor: TuiState['taskEditor'] | undefined;
  /** The spinner frame drawn, for a running row only. */
  spinner: number | undefined;
  paint: string;
  lines: TaskLines;
}

/** Rows by width, parent and task id. Rows of tasks gone from the plan go oldest first. */
const rowCache = new Map<string, RowEntry>();
const ROWS_HELD = 4096;

/** Switches for tests that compare frames with the caches cold, warm and off. */
export const planRowCache = {
  enabled: true,
  clear(): void {
    rowCache.clear();
    bodies.length = 0;
  },
};

export function planLayout(state: TuiState, rows: number, cols: number): PlanLayout {
  const body = planBody(state, cols);
  return { ...body, rows, maxScroll: Math.max(0, body.lines.length - rows) };
}

function planBody(state: PlanInputs & Pick<TuiState, 'now'>, cols: number): PlanBody {
  const minute = minuteOf(state);
  if (!planRowCache.enabled) return layPlanBody(state, cols, minute);
  const inputs: unknown[] = [...PLAN_INPUTS.map((field) => state[field]), minute];
  const paint = paintKey();
  const at = bodies.findIndex((entry) => entry.cols === cols && entry.paint === paint && entry.inputs.every((value, i) => value === inputs[i]));
  if (at >= 0) return bodies[at].body;
  const body = layPlanBody(state, cols, minute);
  // A plan the pane no longer shows is let go of, task views and all: the
  // memo is for one plan read at several widths, and the rows laid out just
  // now replaced every entry of this plan that was still current.
  if (bodies[0] && bodies[0].tasks !== state.tasks) {
    bodies.length = 0;
    for (const [key, entry] of rowCache) if (entry.tasks !== state.tasks) rowCache.delete(key);
  }
  bodies.unshift({ tasks: state.tasks, inputs, cols, paint, body });
  bodies.length = Math.min(bodies.length, BODIES_HELD);
  return body;
}

function layPlanBody(state: PlanInputs, cols: number, minute: number): PlanBody {
  const { done, total } = planProgressCount(state.tasks);
  const totalUsage = tasksTotalText(state.tasks);
  const unmerged = state.runMerge?.handoff.landed.length ?? 0;
  const view = planView(state);
  const count = `${done}/${total}${view.grouped ? ` · ${filterLabel(filterOf(state), view.list.counts)}` : ''}`;
  // The heading of what needs the person has its number.
  const hints = view.grouped ? runHold(state) : runHints(state);
  const hint = hints.find((h) => width(`Plan ${count} · ${h}`) <= cols) ?? hints.at(-1);
  const lines = [
    paneTitle(`${count}${hint ? ` · ${hint}` : ''}`, view.grouped ? PLAN_KEYS.filter.hint : '', cols),
    totalUsage ? style.grey(truncate(totalUsage, cols)) : '',
  ];
  if (unmerged > 0) {
    const landed = style.dim(truncate(`${unmerged} landed task${unmerged === 1 ? '' : 's'} not merged: /merge`, cols));
    if (totalUsage) lines.push(landed);
    else lines[1] = landed;
  }
  const firstRowLine = lines.length;

  // Before the runners load, every task would read as on a runner that is off.
  const runnerScope = state.runners.length > 0
    ? { enabledRunners: state.runners.filter((r) => r.enabled).map((r) => r.id), allowlist: state.allowlist, models: modelsByRunnerOf(state.models) }
    : undefined;
  const rowSpans: LineSpan[] = [];
  // An expanded task starts its editor at the end of its prompt. For a long
  // prompt, keeping only the task heading visible makes edits appear to do
  // nothing because the caret is below the viewport.
  let editorLine: number | undefined;
  const widest = `#${state.tasks.reduce((most, { order }) => Math.max(most, order), 0)}`.length;
  const drawRow = (row: PlanRow, from: number): void => {
    const i = rowSpans.length;
    if (row.kind !== 'task') {
      lines.push(otherLine(state, row, i, cols));
    } else {
      const taskStart = lines.length;
      const renderedTask = cachedTaskLines(state, row, i, cols, { runnerScope, grouped: view.grouped, minute, widest });
      if (row.task.id === state.expandedTaskId && renderedTask.editorLine !== undefined) editorLine = taskStart + renderedTask.editorLine;
      for (const line of renderedTask.lines) lines.push(line);
    }
    rowSpans.push({ start: from, end: lines.length - 1 });
  };
  for (const { heading, rows } of view.sections) {
    let from = lines.length;
    // The heading comes into view with its first row.
    if (heading !== null) lines.push(style.bold(truncate(heading, cols)));
    for (const row of rows) {
      // A plan read before it starts has a blank line between its tasks; a subtask stays tight to its parent.
      if (!view.grouped && rowSpans.length > 0 && row.kind === 'task' && !row.parent) { lines.push(''); from = lines.length; }
      drawRow(row, from);
      from = lines.length;
    }
  }
  if (view.grouped && view.rows.length === 0) lines.push(style.grey(truncate(PLAN_FILTER_EMPTY[filterOf(state) ?? 'needs-you'], cols)));

  const selected = rowSpans[state.selectedTask] ?? { start: firstRowLine, end: firstRowLine };
  const anchor = editorLine === undefined ? selected : { start: editorLine, end: editorLine };
  return { lines, rowSpans, anchor };
}

/** The pane's pinned line; the key that changes what it shows stands at its end, where there is room. */
function paneTitle(said: string, keyHint: string, cols: number): string {
  const left = cols - width(`Plan ${said}`) - width(keyHint);
  return truncate(`${style.bold(style.brand('Plan'))} ${style.grey(said)}${keyHint && left >= 2 ? `${' '.repeat(left)}${style.grey(keyHint)}` : ''}`, cols);
}

/**
 * One row's lines, laid out again only when something it reads changed: its
 * task and parent, the whole plan (which its dependency and loop references
 * are read off), the runner settings its warnings come from, the child tree
 * a delegated row counts questions in, and its own selection, expansion,
 * editor and spinner.
 */
function cachedTaskLines(state: PlanInputs, planRow: TaskPlanRow, index: number, cols: number, pane: PaneFacts): TaskLines {
  if (!planRowCache.enabled) return taskLines(state, planRow, index, cols, pane);
  const { task, parent, entry, fold } = planRow;
  const { grouped, widest } = pane;
  const context = [state.modesByRunner, state.runners, state.allowlist, state.models, state.childTree, state.sessionId, widest];
  const selected = state.focus === 'plan' && !state.cursorLost && index === state.selectedTask;
  const open = state.expandedTaskId === task.id;
  const detail = open && state.taskDetail;
  const editor = open ? state.taskEditor : undefined;
  const frame = state.spinnerFrame % SPINNER.length;
  const paint = paintKey();
  const key = `${cols}\u0000${parent?.id ?? ''}\u0000${task.id}`;
  const held = rowCache.get(key);
  if (
    held && held.task === task && held.parent === parent && held.tasks === state.tasks && held.selected === selected && held.editor === editor
    && held.entry === entry && held.grouped === grouped && held.fold === fold && held.detail === detail && (held.minute === undefined || held.minute === pane.minute)
    && (held.spinner === undefined || held.spinner === frame) && held.paint === paint
    && held.context.every((value, i) => value === context[i])
  ) {
    return held.lines;
  }
  const lines = taskLines(state, planRow, index, cols, pane);
  rowCache.delete(key);
  rowCache.set(key, { task, parent, entry, grouped, fold, detail, minute: task.idleSince ? pane.minute : undefined, tasks: state.tasks, context, selected, editor, spinner: lines.spins ? frame : undefined, paint, lines });
  if (rowCache.size > ROWS_HELD) {
    const oldest = rowCache.keys().next().value;
    if (oldest !== undefined) rowCache.delete(oldest);
  }
  return lines;
}

const clampOffset = (layout: PlanLayout, offset: number): number =>
  Math.max(0, Math.min(layout.maxScroll, offset));

/**
 * The offset that puts `span` fully on screen, moving `offset` no further than
 * that takes: one that is already visible stays put, one above lands on the
 * first body line, one below on the last. A span taller than the body cannot be
 * both, so its first line wins. Reaching the first row shows the spacer under
 * the header again rather than stopping one line short of it, when the body is
 * tall enough to hold both.
 */
export function revealOffset(layout: PlanLayout, offset: number, span: LineSpan): number {
  const at = clampOffset(layout, offset);
  const bodyHeight = layout.rows - 1;
  // The spacer under the header comes back with the first row only if the row
  // still fits under it — a one-line body would otherwise show nothing but the spacer.
  const first = span.start <= (layout.rowSpans[0]?.start ?? layout.anchor.start) && span.end <= bodyHeight ? 0 : span.start - 1;
  if (span.start < 1 + at || span.end - span.start + 1 > bodyHeight) return clampOffset(layout, first);
  if (span.end > at + layout.rows - 1) return clampOffset(layout, span.end - layout.rows + 1);
  return at;
}

/**
 * Where the plan pane's viewport actually sits: the absolute offset, clamped to
 * what exists. `null` means nothing has positioned it yet, so it is the least
 * scroll from the top that shows what the pane must keep on screen.
 */
export function planOffset(layout: PlanLayout, planScroll: number | null): number {
  if (planScroll === null) return revealOffset(layout, 0, layout.anchor);
  return clampOffset(layout, planScroll);
}

/**
 * The first row a viewport at `offset` shows in full, else the one covering its
 * top line — paging forward lands the selection where the reader's eye starts.
 */
export function topRowInView(layout: PlanLayout, offset: number): number {
  const top = 1 + offset;
  const whole = layout.rowSpans.findIndex((span) => span.start >= top && span.end <= offset + layout.rows - 1);
  if (whole >= 0) return whole;
  const covering = layout.rowSpans.findIndex((span) => span.end >= top);
  return covering >= 0 ? covering : layout.rowSpans.length - 1;
}

/** The mirror of `topRowInView`, for paging back. */
export function bottomRowInView(layout: PlanLayout, offset: number): number {
  const bottom = offset + layout.rows - 1;
  const spans = layout.rowSpans;
  for (let i = spans.length - 1; i >= 0; i--) {
    if (spans[i].start >= 1 + offset && spans[i].end <= bottom) return i;
  }
  for (let i = spans.length - 1; i >= 0; i--) {
    if (spans[i].start <= bottom) return i;
  }
  return 0;
}

/**
 * The row to keep selected once the viewport has moved to `offset`: the same
 * one while any of it is still on screen, otherwise the nearest one that is.
 */
export function rowNearestView(layout: PlanLayout, offset: number, row: number): number {
  const span = layout.rowSpans[row];
  if (!span) return row;
  if (span.end < 1 + offset) return topRowInView(layout, offset);
  if (span.start > offset + layout.rows - 1) return bottomRowInView(layout, offset);
  return row;
}

/** The plan pane's geometry at the size it is about to be painted. */
export function planScrollExtent(state: TuiState): PlanLayout {
  const { plan } = bodyPanes(state);
  // A pane with no room has nothing to scroll; measuring it anyway would
  // invent an offset the user can never see.
  if (!plan || plan.rows === 0) {
    return { lines: [], rowSpans: [], anchor: { start: 0, end: 0 }, rows: 0, maxScroll: 0 };
  }
  return planLayout(state, plan.rows, plan.cols);
}

/** The discovered catalog per runner, rebuilt from the models each was tagged with, so an allowlist is read as the planner reads it. */
function modelsByRunnerOf(models: readonly ModelView[]): Record<string, DiscoveredModel[]> {
  const out: Record<string, DiscoveredModel[]> = {};
  for (const m of models) {
    for (const runner of m.runners ?? []) (out[runner] ??= []).push({ modelId: m.id, modelLabel: m.label, variants: [] });
  }
  return out;
}

interface TaskLines {
  readonly lines: readonly string[];
  /** The zero-based line within `lines` containing the prompt editor caret. */
  editorLine?: number;
  /** Whether a spinner frame is drawn in it, so the next frame draws it again. */
  spins: boolean;
}

interface RunnerScope {
  enabledRunners: string[];
  allowlist: TuiState['allowlist'];
  models: Record<string, DiscoveredModel[]>;
}

/** What a task is, in three letters. */
function kindTag(row: TaskRowView): string {
  switch (row.kind) {
    case 'user': return style.yellow('MAN');
    case 'script': return style.cyan('SCR');
    case 'ops': return style.magenta('OPS');
    case 'delegated': return style.cyan('SUB');
    case 'ai': return row.research ? style.cyan('RES') : style.grey(' AI');
  }
}

/** What every row of one pane is drawn with. */
interface PaneFacts {
  runnerScope: RunnerScope | undefined;
  /** The plan is under way: a row is one line under its group's heading. */
  grouped: boolean;
  minute: number;
  /** Columns the longest reference takes, so the titles line up. */
  widest: number;
}

/** From here a pane has room for a column of states; under it each stands at the end of its line. */
const STATE_COLUMN_FROM = 72;

const caretOf = (selected: boolean): string => (selected ? style.brand('❯') : ' ');

/** One line: the head, the title, and at the end how far it is and how it stands. */
function columnLine(cols: number, head: string, title: string, { progress, text }: RowWords, paint: (text: string) => string, selected: boolean, aside = ''): string {
  const room = Math.max(1, cols - width(head));
  const column = cols >= STATE_COLUMN_FROM ? Math.min(40, Math.floor(cols * 0.3)) : 0;
  // Who does it is said only where nothing else is, and never at the title's cost.
  const plain = !text && !progress && aside && width(title) + 2 + Math.max(column, width(aside)) <= room;
  const said = text || (plain ? aside : '');
  // A state too long for its place takes what a short title leaves.
  const spare = room - width(title) - 1 - (progress ? width(progress) + 1 : 0);
  const state = truncate(said, Math.max(column || Math.max(8, Math.floor(cols * 0.42)), spare));
  const end = [progress && style.grey(progress), state && (text ? paint(state) : style.grey(state)) + ' '.repeat(Math.max(0, column - width(state)))].filter(Boolean).join(' ');
  const ends = progress && !state && column > 0 ? `${end} ${' '.repeat(column)}` : end;
  if (!ends) return head + (selected ? style.bold(truncate(title, room)) : truncate(title, room));
  const left = Math.max(1, room - width(ends) - 1);
  const shown = truncate(title, left);
  return `${head}${selected ? style.bold(shown) : shown}${' '.repeat(Math.max(0, left - width(shown)))} ${ends}`;
}

/** The fold mark of a row with others inside it. */
const FOLD_MARK: Readonly<Record<Fold, string>> = { none: ' ', closed: '▸', open: '▾' };

/** A row that is no task's: the fold of what is over, a wait of the run, or a subplanner inside another. */
function otherLine(state: PlanInputs, row: Exclude<PlanRow, { kind: 'task' }>, index: number, cols: number): string {
  const selected = state.focus === 'plan' && !state.cursorLost && index === state.selectedTask;
  const caret = caretOf(selected);
  if (row.kind === 'fold') return truncate(`${caret} ${style.bold(`${FOLD_MARK[row.open ? 'open' : 'closed']} ${row.label}`)}`, cols);
  if (row.kind === 'wait') {
    const words = sanitize(waitWords(row.wait).line).replace(/\s+/g, ' ').trim();
    const line = truncate(`${caret} ${STATUS_PAINT.awaiting(LIST_ICON.awaiting)}   ${words}`, cols);
    return selected ? style.bold(line) : line;
  }
  const words = planRowWords(row.plan, state.childTree, row.read);
  const icon = STATUS_PAINT[words.mark](words.mark === 'running' ? RUNNING_MARK : LIST_ICON[words.mark]);
  const head = `${caret} ${icon} ${FOLD_MARK[row.fold]} ${'  '.repeat(row.depth)}└ `;
  return columnLine(cols, head, sanitize(row.plan.title).replace(/\s+/g, ' ').trim(), words, STATUS_PAINT[words.mark], selected);
}

/** What only the person can mend is said in full under its row: a word in a column is not enough to act on. */
function needsLines(row: TaskRowView, cols: number, pad: string): string[] {
  const lines: string[] = [];
  if (row.conflict && !row.conflict.resolver) lines.push(...conflictLines(row.conflict, cols, pad));
  if (row.opsChangedFiles) lines.push(...statusLines(style.yellow, '⚠', OPS_CHANGED, cols, pad));
  return lines;
}

const OPS_CHANGED = uiText('an ops task changed tracked files: check them, then m done or /retry');

function conflictLines(conflict: NonNullable<TaskRowView['conflict']>, cols: number, pad: string): string[] {
  const where = conflict.repo ? ` in ${conflict.repo}` : '';
  const files = conflict.files ? ` (${conflict.files})` : '';
  const held = conflict.resolver ? `task ${conflict.resolver} is resolving it` : 'its work is kept on its own branch';
  return statusLines(style.red, '⚠', `merge conflict${where}${files}: ${held}`, cols, pad);
}

function taskLines(state: PlanInputs, planRow: TaskPlanRow, index: number, cols: number, { runnerScope, grouped, minute, widest }: PaneFacts): TaskLines {
  const { task, parent, entry } = planRow;
  // A parent that is itself a subtask lends its whole path, so the row reads "2.1.1".
  const labelled = parent && { ...parent, label: taskPlacement(state.tasks, parent.id)?.label };
  const row = taskRowView(task, { parent: labelled, tasks: state.tasks, modes: modesForTask(state.modesByRunner, task), runnerScope });
  const selected = state.focus === 'plan' && !state.cursorLost && index === state.selectedTask;
  const expanded = state.expandedTaskId === task.id && state.taskDetail;
  const rawIcon = row.status === 'running' ? SPINNER[state.spinnerFrame % SPINNER.length] : STATUS_ICON[row.status];
  const spins = row.status === 'running';
  const icon = STATUS_PAINT[row.status](rawIcon);
  const kind = row.running ? style.cyan('RUN') : kindTag(row);
  const caret = caretOf(selected);

  // A subtask row names itself by its dotted order ("2.1") and steps in under
  // its parent; the top-level order number keeps its two-wide pad.
  const orderLabel = parent ? row.orderLabel : row.orderLabel.padStart(2);
  const indent = parent ? '  ' : '';
  const now = minute * 60_000;
  const words = !grouped ? null : entry ? listRowWords(entry, row, now) : subRowWords(row, task, now);
  const head = words ? listHead(state, planRow, words, row, caret, widest) : `${indent}${caret} ${icon} ${orderLabel} ${kind} `;
  if (words && !expanded) {
    const mark = STATUS_PAINT[words.mark];
    const aside = words.mark === 'running' ? [row.runner, task.assignedModel?.modelLabel].filter(Boolean).join(' · ') : '';
    const line = columnLine(cols, head, task.title.replace(/\s+/g, ' '), words, words.mark === 'todo' ? style.grey : mark, selected, aside);
    return { lines: [line, ...(entry?.group === 'needs-you' || parent ? needsLines(row, cols, '      ') : [])], spins: words.mark === 'running' };
  }
  const titleRoom = Math.max(1, cols - width(head));
  const wrappedTitle = wrap(task.title, titleRoom);
  const shownTitle = expanded ? wrappedTitle : wrappedTitle.slice(0, 2);
  if (!expanded && wrappedTitle.length > shownTitle.length) {
    const last = shownTitle.length - 1;
    shownTitle[last] = truncate(`${shownTitle[last]}…`, titleRoom);
  }
  const continuation = ' '.repeat(width(head));
  const lines = shownTitle.map((line, lineIndex) => {
    const prefix = lineIndex === 0 ? head : continuation;
    return prefix + (selected ? style.bold(line) : line);
  });

  const model = task.assignedModel?.modelLabel ?? (task.type === 'ai' ? uiText('default model') : '');
  const effort = task.type === 'ai'
    ? `effort: ${task.assignedModel?.thinkingEffort ?? 'default'}`
    : '';
  const mode = task.type === 'ai'
    ? `mode: ${task.taskMode ?? 'default'}${row.autonomous ? style.yellow(' ⚡') : ''}`
    : '';
  const runner = row.runner ?? '';
  const bodyPad = parent ? '      ' : '    ';
  // Only a state that wants the user gets a word: a runner approval ("enter
  // opens it") and a task stopped at a question — and a report received while
  // its attempt winds down, a runner still connecting Ordewell's tools, or an
  // attempt running long (ADR-0018 W1), which the spinner alone would hide. Running and
  // quiet are the status glyph's job — the spinner and the static '~' — so a
  // running row reads `runner · model` and nothing is repeated above it.
  const activity = row.approvals
    ? `${inRow(row.approvals)}: enter opens it`
    : row.awaiting ? inRow(row.awaiting) : row.receipt ? inRow(row.receipt) : row.attaching ? inRow(row.attaching) : row.runningLong ? inRow(row.runningLong) : '';
  const skills = (task.skills ?? []).join(' · ');
  // A delegated task has no runner or model: its child's tasks and what is left of its budget take their place.
  const delegated = state.delegationOffered ? row.delegated : null;
  const below = delegated && state.sessionId ? leftToPersonBelow(state.childTree, state.sessionId, task.id) : 0;
  const questions = below === 0 ? '' : `${below === 1 ? '1 question' : `${below} questions`} below: enter`;
  // A running row's tag says RUN, so the mark moves to the line beneath it.
  const meta = delegated
    ? [questions, activity, inRow(delegated.counts ?? ''), inRow(delegated.tokens ?? '')]
    : [activity, ...(row.research && row.running ? [style.cyan('research')] : []), runner, model];
  // The variant rides on the meta line only when the whole line still fits;
  // when it does not, the effort gives way rather than truncating the model.
  const variant = task.type === 'ai' ? sanitize(task.assignedModel?.thinkingEffort ?? '') : '';
  const withVariant = variant ? [...meta, variant] : meta;
  const metaLine = variant && width(`${continuation}${withVariant.filter(Boolean).join(' · ')}`) <= cols
    ? withVariant
    : meta;
  const metaText = metaLine.filter(Boolean).join(' · ');
  // Runner and model hang under the title. Warnings and the expanded sheet
  // keep the shallower `bodyPad`: they need the room more than the alignment.
  if (metaText) lines.push(style.grey(truncate(`${continuation}${metaText}`, cols)));
  if (row.loop) lines.push(...loopLines(row.loop, cols, bodyPad));
  // The task already reads as not started, so without this a Stop that is still waiting on a subtree looks finished (ADR-0055 D16).
  if (delegated?.stopping) lines.push(...statusLines(style.yellow, '⏸', inRow(delegated.stopping), cols, bodyPad));
  // The one isolation state that needs the user; every other stays out of the
  // row and shows only in the expanded detail below.
  if (row.conflict) lines.push(...conflictLines(row.conflict, cols, bodyPad));
  // It starts by itself, so it is no warning; `c` withdraws it.
  if (row.repairWaiting) {
    const files = row.repairWaiting.files ? ` (${row.repairWaiting.files})` : '';
    lines.push(...statusLines(style.yellow, '⏸', `${inRow(row.repairWaiting.label)}${files}`, cols, bodyPad));
  }
  // `attempt` is absent only for a task shown straight from a reloaded plan,
  // before the live stream has caught up.
  if (row.repairing) {
    const files = row.repairing.files ? ` in ${row.repairing.files}` : '';
    const attempt = row.repairing.attempt ? ` (attempt ${row.repairing.attempt.attempt}/${row.repairing.attempt.limit})` : '';
    lines.push(...statusLines(style.yellow, '↻', `repairing conflict${files}${attempt}`, cols, bodyPad));
  }
  // A merge gate holds the task as plainly as a task that waits on the user (ADR-0020).
  if (row.mergeGate) {
    lines.push(...statusLines(style.yellow, '⏸', `waits for Merge all: ${row.mergeGate.join(', ')} not merged into your branch yet`, cols, bodyPad));
  }
  // Named as it is, not lowercased like the other labels: a model's label is a proper name.
  if (row.assignmentFlag) {
    lines.push(...statusLines(style.yellow, '⚠', assignmentFlagText(row), cols, bodyPad));
  }
  if (row.waitsForApproval) {
    lines.push(...statusLines(style.yellow, '⏸', `${inRow(row.waitsForApproval)} · f approves it · /run approves all`, cols, bodyPad));
  }
  if (row.holdReason) {
    lines.push(...statusLines(style.yellow, '⏸', `${inRow(holdLabel(row.holdReason))} · retry or f start when ready`, cols, bodyPad));
  }
  if (row.roomWait) {
    lines.push(...statusLines(style.grey, '⏸', inRow(row.roomWait), cols, bodyPad));
  }
  if (row.redoneBy) {
    lines.push(...statusLines(style.grey, '↷', `${inRow(redoneByLabel(row.redoneBy))}: it closes as replaced once that passes`, cols, bodyPad));
  }
  if (row.blockedBy) {
    lines.push(...statusLines(style.red, '⊘', `${inRow(blockedByLabel(row.blockedBy))}: runs once ${row.blockedBy.length === 1 ? 'it is retried and passes' : 'they are retried and pass'}`, cols, bodyPad));
  }
  if (row.status === 'skipped') {
    lines.push(...statusLines(style.grey, '»', `${inRow(skippedLabel(row.skipReason))}: nothing of it landed; m done lands its kept work`, cols, bodyPad));
  }
  const resumable = row.actions.includes('resume-now');
  if (row.resumes) {
    const until = task.awaitingReason === 'turn-failed' ? 'after a failed turn' : 'once the usage limit resets';
    lines.push(...statusLines(style.yellow, '⏸', `${inRow(row.resumes)}, ${until}: ${resumable ? 'r resume now · ' : ''}c don't resume`, cols, bodyPad));
  } else if (resumable) {
    lines.push(...statusLines(style.yellow, '⏸', task.awaitingReason === 'turn-failed' ? uiText('its turn failed, with no retry scheduled: r resume now') : uiText('waits for the usage limit to reset: r resume now'), cols, bodyPad));
  }
  if (row.opsChangedFiles) {
    lines.push(...statusLines(style.yellow, '⚠', OPS_CHANGED, cols, bodyPad));
  }
  if (row.repaired?.landed) {
    lines.push(...statusLines(style.grey, '↻', `landed after repairing conflict in ${row.repaired.files}`, cols, bodyPad));
  }

  let editorLine: number | undefined;
  if (expanded) {
    if (row.handoff) {
      // The commit subject and summary are the author's text, so they are cleaned here rather than in core.
      lines.push(...taskText('Handoff', handoffPeekParts(row.handoff).map(sanitize).join(' · '), cols, bodyPad));
    }
    if (skills) lines.push(style.grey(truncate(`${bodyPad}skills: ${skills}`, cols)));
    if (effort || mode) lines.push(style.grey(truncate(`${bodyPad}${[effort, mode].filter(Boolean).join(' · ')}`, cols)));
    lines.push(style.grey(`${bodyPad}${taskStatusLabel(taskStatusKind(task))}`));
    if (task.isolation && task.isolation.state !== 'none' && task.isolation.branch) {
      lines.push(...taskText('Branch', task.isolation.branch, cols, bodyPad));
      if (row.repos.length > 0) lines.push(...taskText('Repos', row.repos.join(', '), cols, bodyPad));
      // An integrated task's worktree is gone; naming it would point at nothing.
      if (task.isolation.state !== 'integrated' && task.isolation.worktree) {
        lines.push(...taskText('Worktree', task.isolation.worktree, cols, bodyPad));
      }
    }
    if (row.research) {
      lines.push(...taskText('Research', uiText('Read-only: it lands nothing. Its report wakes the planner when it ends.'), cols, bodyPad));
    }
    if (row.kind === 'delegated') {
      lines.push(...taskText('Delegated', uiText('Runs as a child plan of its own, in one worktree. Enter opens its subplanner and tasks; l opens its log, which shows what its tasks do, and its report what they found.'), cols, bodyPad));
      if (task.goal) lines.push(...taskText('Goal', task.goal, cols, bodyPad));
    }
    if (row.kind === 'ops') {
      lines.push(...taskText('Ops', uiText('Runs in your checkout, not a worktree, once the work it depends on is merged. O makes it a change task.'), cols, bodyPad));
    }
    // Where an ops task shows its prompt: the body is what runs and what the
    // user consented to, so it is shown whole and verbatim (ADR-0035).
    if (row.kind === 'script') {
      lines.push(...taskText('Script', scriptTaskText(task).replace(/\t/g, '    '), cols, bodyPad));
      lines.push(...taskText('Ops', uiText('Runs in your checkout with no model, once the work it depends on is merged.'), cols, bodyPad));
    }
    if (row.forcedPastGate) {
      lines.push(...taskText('Forced', `Started before the work of ${row.forcedPastGate.join(', ')} was merged into your branch.`, cols, bodyPad));
    }
    if (row.autonomous) {
      lines.push(...taskText(uiText('Autonomy'), uiText('Runs without permission prompts (Full). Change the level with /settings.'), cols, bodyPad));
    }
    // The prompt editor is seeded from prompt ?? description ?? title, so only
    // show the static description when it carries information the editor won't.
    const editableSeed = row.kind === 'script' ? task.title : task.prompt ?? task.description ?? task.title;
    if (task.description && task.description !== task.title && task.description !== editableSeed) {
      lines.push(...taskText('Description', task.description, cols, bodyPad));
    }
    if (state.taskEditor) {
      // Wrap the prompt once and derive both the caret's line (for scroll
      // anchoring) and the painted rows from it — a second `cursorPosition`
      // call would re-wrap the whole prompt every frame.
      const room = Math.max(1, cols - width(bodyPad));
      const wrapped = wrapLines(state.taskEditor.text, room);
      const cp = cursorInLines(wrapped, state.taskEditor.cursor, state.taskEditor.text.length);
      editorLine = lines.length + 1 + cp.line;
      lines.push(...taskPromptLines(wrapped, cp, bodyPad));
    }
    if (row.dependencies.length > 0) {
      lines.push(...taskText(uiText('Depends on'), row.dependencies.join(', '), cols, bodyPad));
    }
    // A script's body and a delegated task's goal are the planner's to write: there is no editor to save or cancel.
    // A delegated task under way starts no second time, and a plan below the root is only read here (ADR-0055 D20).
    if (row.kind === 'script' || row.kind === 'delegated' || state.child) {
      const editable = !state.child && (row.kind === 'script' || row.status === 'todo' || row.status === 'blocked');
      lines.push(style.grey(`${bodyPad}esc collapse${editable ? ' · f start · D deps · d remove' : ''}`));
      return { lines, editorLine, spins };
    }
    // Two lines: the assignment keys plus the edit verbs no longer fit the plan
    // pane on one, and a truncated hint hides the keys it exists to teach. They
    // are named as what leaving the editor gets you, not as keys that work here
    // — while the prompt is open every letter types into it.
    lines.push(style.grey(uiText('{bodyPad}enter save · esc cancel', { bodyPad })));
    lines.push(style.grey(truncate(`${bodyPad}then R runner · o model · e effort · M mode · D deps · K skills · O ops`, cols)));
  }

  return { lines, editorLine, spins };
}

/** The marks before a title: the cursor, how it stands, whether it unfolds, its reference, and whose plan it is. */
function listHead(state: PlanInputs, planRow: TaskPlanRow, words: RowWords, row: TaskRowView, caret: string, widest: number): string {
  const { parent } = planRow;
  const icon = STATUS_PAINT[words.mark](words.mark === 'running' ? SPINNER[state.spinnerFrame % SPINNER.length] : LIST_ICON[words.mark]);
  const ref = `#${row.orderLabel}`;
  // What a runner does with a prompt is the rule: only the others are named.
  const tag = row.kind === 'delegated' ? style.cyan('⑂') : row.kind === 'ai' && !row.research ? '' : kindTag(row);
  return `${caret} ${icon} ${FOLD_MARK[planRow.fold]} ${parent ? '  '.repeat(row.orderLabel.split('.').length - 1) : ''}${ref.padEnd(parent ? 0 : widest)} ${tag ? `${tag} ` : ''}`;
}

/**
 * A row's status line, wrapped under its glyph rather than cut off at the
 * pane's edge: it says what the user can do, and the end of it is the part
 * they act on.
 */
const LOOP_PAINT: Record<LoopCheckState, (text: string) => string> = {
  waiting: style.grey,
  running: style.grey,
  repeating: style.yellow,
  stopped: style.red,
  passed: style.green,
  'out-of-rounds': style.red,
  failed: style.red,
  ended: style.grey,
};

/**
 * A loop's check and body are linked by the same glyph and the check's
 * reference (ADR-0045): the check says its round and which tasks run if it
 * fails, and each of those says which check it runs for.
 */
function loopLines(loop: TaskRowLoop, cols: number, pad: string): string[] {
  const paint = loop.role === 'body' ? style.cyan : LOOP_PAINT[loop.state];
  return statusLines(paint, '↻', loopRowParts(loop).map(inRow).join(' · '), cols, pad);
}

function statusLines(paint: (text: string) => string, glyph: string, text: string, cols: number, pad: string): string[] {
  const lead = `${pad}${glyph} `;
  const room = Math.max(1, cols - width(lead));
  return wrap(text, room).map((line, i) => paint(`${i === 0 ? lead : ' '.repeat(width(lead))}${line}`));
}

function taskText(label: string, text: string, cols: number, pad = '    '): string[] {
  const room = Math.max(1, cols - width(pad));
  return [
    style.grey(`${pad}${label}`),
    ...wrap(text, room).map((line) => `${pad}${line}`),
  ];
}

/** Paints an already-wrapped prompt with its caret. Indented to match taskText. */
function taskPromptLines(wrapped: WrapLine[], cursor: CursorPosition, pad = '    '): string[] {
  return [
    style.grey(uiText('{pad}Prompt', { pad })),
    ...wrapped.map(({ line }, i) => {
      if (i !== cursor.line) return `${pad}${line}`;
      const col = cursor.col;
      const caret = firstGrapheme(line.slice(col)) || ' ';
      return `${pad}${line.slice(0, col)}${style.inverse(caret)}${line.slice(col + caret.length)}`;
    }),
  ];
}

// ── Help overlay ─────────────────────────────────────────────────────────────

const CATEGORY_TITLE: Record<SlashCategory, string> = {
  planning: 'Planning',
  tasks: 'Tasks',
  models: uiText('Models & providers'),
  skills: 'Skills',
  session: 'Sessions',
  system: 'System',
};

/** Which sheet the help overlay shows: the slash commands, or the plan pane's keys (`?`). */
export type HelpSheet = 'commands' | 'keys';

/**
 * The sheet, the rows of it that fit, and how far it scrolls. The sheet
 * is taller than most terminals, and it is the one overlay with an offset of
 * its own — so it needs the same exact bound the panes do.
 */
export interface HelpLayout {
  lines: string[];
  /** Rows of the sheet the frame can show at once. */
  room: number;
  maxScroll: number;
}

/** The key sheet's rows: one table, grouped, built from the entries the footer picks its hints from. */
function keySheetBody(cols: number, belowRoot: boolean): string[] {
  const body: string[] = [];
  for (const [group, keys] of planKeysByGroup(belowRoot)) {
    body.push(style.bold(group));
    for (const { keys: label, meaning } of keys) {
      body.push(`  ${pad(label, Math.min(14, cols - 6))} ${style.grey(meaning)}`);
    }
    body.push('');
  }
  if (!belowRoot) body.push(
    style.bold(uiText('While editing a task prompt')),
    ...TASK_EDITOR_KEYS.map(({ keys, meaning }) => `  ${pad(keys, Math.min(14, cols - 6))} ${style.grey(meaning)}`),
  );
  return body;
}

function commandSheetBody(cols: number, listing: ListingContext): string[] {
  const body: string[] = [];
  for (const [category, title] of Object.entries(CATEGORY_TITLE) as [SlashCategory, string][]) {
    const commands = slashCommandTable().filter((c) => c.category === category && listedNow(c, listing));
    if (commands.length === 0) continue;
    body.push(style.bold(uiText(title)));
    for (const command of commands) {
      body.push(`  ${pad(command.usage, Math.min(38, cols - 6))} ${style.grey(command.description)}`);
    }
    body.push('');
  }
  body.push(
    style.grey(uiText('tab switches panes · pgup/pgdn scroll · ctrl-o toggles full detail · ctrl-l clears · ctrl-c quits')),
    style.grey(uiText('alt-enter inserts a newline · ? lists the plan pane\'s keys, once there')),
    style.grey(uiText('in /inbox, ? explains the open item')),
    style.grey(uiText('  in the planner chat, ctrl-s sends all now: stops the turn and sends every queued message with your text')),
    style.grey(uiText('  esc takes back your newest queued message (drops it beside a draft), else esc twice stops · ctrl-r removes any client\'s newest')),
  );
  // One line each: the sheet clips every line to the frame, and the task
  // view's keys run far past any width on a single one.
  body.push(
    '',
    style.bold(uiText('In a task chat (enter on a started task)')),
    style.grey(uiText('  ctrl-s sends all now: interrupts the step and delivers every queued message with your text')),
    style.grey(uiText('  esc takes back the newest queued message (drops it beside a draft), then clears the draft, then returns')),
    style.grey(uiText('  ctrl-n/ctrl-p pick a pending message · ctrl-r removes it')),
    style.grey(uiText('  ctrl-x stops the runner\'s turn, which then waits for you · on a usage-limit pause, it cancels the resume')),
    style.grey(uiText('  at a tool request, ctrl-y allows, ctrl-t allows for the task, ctrl-g denies with your text')),
    style.grey(uiText('  at a checkpoint, enter replies, ctrl-y approves, ctrl-g rejects with your text · or /checkpoint <id> approve|reject [reason]')),
    style.grey(uiText('  alt←/→ changes attempt')),
    '',
    style.bold(uiText('In a subplanner (enter on a delegated task)')),
    style.grey(uiText('  l opens a delegated task\'s own log')),
    style.grey(uiText('  esc takes back the newest held message, then clears the draft, then goes back one plan')),
    style.grey(uiText('  enter holds a message until the subplanner\'s turn ends · ctrl-s sends all held, without interrupting it')),
    style.grey(uiText('  a question takes the same keys as a checkpoint')),
    style.grey(uiText('  an ended plan is read-only: continue or retry its task from the plan above · /stop asks whether to stop that plan or the whole run · c stops one task')),
  );
  return body;
}

export function helpLayout(rows: number, cols: number, sheet: HelpSheet = 'commands', listing: ListingContext = { resendPending: false }, belowRoot = false): HelpLayout {
  const body = sheet === 'keys' ? keySheetBody(cols, belowRoot) : commandSheetBody(cols, listing);

  // The sheet is a table: clip long descriptions to one row each rather than
  // wrapping them, which would break the two-column alignment.
  const lines = body.map((line) => truncate(line, Math.max(1, cols - 2)));
  // One row for the frame's title, one for the sheet's own footer.
  const room = Math.max(1, rows - 2);
  return { lines, room, maxScroll: Math.max(0, lines.length - room) };
}

/**
 * The planner's decision record as a read-only sheet, grouped by kind
 * (`recordView` decides what stands). The text is the planner's or the user's
 * own, so it is sanitized where it is drawn.
 */
export function recordLayout(record: readonly DecisionRecordEntry[], all: boolean, rows: number, cols: number): HelpLayout {
  const inner = Math.max(1, cols - 2);
  const view = recordView(record, all);
  const hanging = (text: string, lead: string): string[] =>
    wrap(sanitize(text).replace(/\s+/g, ' ').trim(), Math.max(1, inner - 2 - lead.length)).map((line, i) => `  ${i === 0 ? lead : ' '.repeat(lead.length)}${line}`);

  const body: string[] = [];
  if (record.length === 0) {
    body.push(style.grey(RECORD_EMPTY));
  } else {
    body.push(style.grey(`${view.standing} standing${view.hidden > 0 ? (all ? ` · ${view.hidden} closed (shown)` : ` · ${view.hidden} closed (/decisions all shows them)`) : ''}`));
    for (const { heading, entries } of view.sections) {
      body.push('', style.bold(heading));
      for (const entry of entries) {
        const tag = closedTag(entry) && style.grey(closedTag(entry));
        body.push(...hanging(entry.text, `${entry.id} `).map((line, i) => (i === 0 ? line + tag : line)));
        if (entry.why) body.push(...hanging(entry.why, 'why: ').map((line) => `    ${line.trimStart()}`));
      }
    }
  }
  const lines = body.flatMap((line) => wrap(line, inner));
  // One row for the frame's title, one for the sheet's own footer.
  const room = Math.max(1, rows - 2);
  return { lines, room, maxScroll: Math.max(0, lines.length - room) };
}

/** How far the record sheet can scroll at the size it is about to be painted. */
export function recordScrollMax(state: TuiState): number {
  const overlay = state.overlay;
  return overlay?.kind === 'record' ? recordLayout(state.decisionRecord, overlay.all === true, bodyRows(state), state.cols).maxScroll : 0;
}

const APPROVAL_HEADLINE: Record<ApprovalRequestView['kind'], string> = {
  shell_command: uiText('The planner wants to run a command'),
  url_fetch: uiText('The planner wants to fetch a URL'),
  web_search: uiText('The planner wants to search the web'),
  mcp_tool: uiText('The planner wants to use an MCP tool'),
  mcp_server: uiText('The planner wants to start a project MCP server'),
  task_start: uiText('The planner wants to start work'),
  external_path: uiText('The planner wants to read a path outside the workspace'),
};

export interface ApprovalLayout {
  /** The card under its title bar: the request, the part of its body in view, and the keys. */
  lines: string[];
  maxScroll: number;
}

/**
 * The planner's approval card. A script's body is what the user consents to
 * (ADR-0035), so it is shown whole when it fits and otherwise scrolls, with the
 * lines out of view counted above and below it: the keys stay on screen, and
 * nothing is cut without saying so.
 */
export function approvalLayout(state: TuiState, request: ApprovalRequestView, scroll: number, rows: number, cols: number): ApprovalLayout {
  const inner = Math.max(1, cols - 2);
  const wrapped = (lines: string[]): string[] => lines.flatMap((line) => wrap(line, inner));
  const queued = state.pendingApprovals.length;
  // The request's text is the model's: an erase left in it could draw a
  // harmless command over the one a yes runs, however it reached the state,
  // and dropping one could drop what it encloses, so it shows as its code.
  const title = wrapped([APPROVAL_HEADLINE[request.kind], '']);
  const subject = [...wrapped(approvalSubject(request.subject).map((line) => `  ${style.yellow(line)}`)), ''];
  const lead = request.body ? [''] : [];
  // Disambiguates the `external_path` case: an auto-tier command like
  // `cat` touching an outside path reads identically to a plain
  // `read_file` without it. Its runs of blanks are counted as the subject's
  // are: a project server's name, which it can carry, is the repository's.
  const detail = request.detail ? [...wrapped(approvalSubject(request.detail).map((line) => style.grey(line))), ''] : [];
  // The grant is wider than the request, so name it rather than letting
  // the user discover it when the next call silently does not prompt. A
  // start is asked every time (ADR-0029), so it grants nothing more. A
  // scope is one line by nature: a line break in it shows as its count.
  const grant = request.kind === 'task_start' ? [] : wrapped([style.grey(uiText('Approving also allows {scope} for the rest of this session.', { scope: approvalSubject(request.scope).join(' ') }))]);
  const keys = wrapped([
    ...(queued > 0 ? [style.grey(uiText('{queued} more waiting.', { queued }))] : []),
    '',
    // ESC is not "deny" while a turn is in flight — it kills the turn and
    // takes this prompt with it. Offering it as the deny key there would
    // teach the wrong thing about the most destructive key on the sheet.
    // With a prompt queued the first ESC takes the newest back instead, so the
    // hint names the take-back rather than the twice-to-stop.
    style.grey(plannerInFlight(state)
      ? state.queuedPrompts.length > 0
        ? `y or enter allows · n denies · esc ${state.editor.text.trim() ? 'drops' : 'takes back'} the newest queued prompt`
        : uiText('y or enter allows · n denies · esc twice stops planning')
      : uiText('y or enter allows · n or esc denies')),
  ]);
  const body = request.body ? wrap(visible(request.body.replace(/\t/g, '    ')).replace(/\n+$/, ''), Math.max(1, inner - 2)).map((line) => `  ${line}`) : [];
  // The title bar takes a row; a window under three rows could show no line of the body between its markers.
  const fits = (fixed: number): boolean => title.length + fixed + 3 <= rows - 1;
  // A foot too long to keep under that window gives it its detail, then its grant, after the body: a line
  // naming the grant and the keys stay on screen. Moved there, the grant is labelled as what it is, not as
  // more of what a yes runs.
  const detailFixed = fits(lead.length + detail.length + grant.length + keys.length);
  const grantFixed = detailFixed || fits(lead.length + grant.length + keys.length);
  const grantNamed = grant.length === 0 || grantFixed ? grant : wrapped([style.grey(uiText('Approving also allows the scope named below for the rest of this session.'))]);
  const foot = [...lead, ...(detailFixed ? detail : []), ...grantNamed, ...keys];
  const movedGrant = ['', ...wrapped([style.grey(uiText('What approving also allows, which is not part of what it runs:'))]), ...grant];
  const moved = [...(detailFixed || detail.length === 0 ? [] : ['', ...detail]), ...(grantFixed || grant.length === 0 ? [] : movedGrant)];
  // A request too long to keep above that window scrolls in it, before the body: the grant and the keys stay on screen.
  const pinned = fits(subject.length + foot.length);
  const head = pinned ? [...title, ...subject] : title;
  const scrolled = [...(pinned ? [] : subject), ...body, ...moved];
  const room = Math.max(3, rows - 1 - head.length - foot.length);
  if (scrolled.length <= room) return { lines: [...head, ...scrolled, ...foot], maxScroll: 0 };
  const window = room - 2;
  const maxScroll = scrolled.length - window;
  const top = Math.min(Math.max(0, scroll), maxScroll);
  const below = scrolled.length - top - window;
  return {
    lines: [
      ...head,
      style.grey(top > 0 ? `  ↑ ${top} more ${top === 1 ? 'line' : 'lines'} above` : uiText('  The start of what it runs:')),
      ...scrolled.slice(top, top + window),
      style.grey(below > 0 ? `  ↓ ${below} more ${below === 1 ? 'line' : 'lines'} below · up/down or pgup/pgdn scrolls` : uiText('  The end.')),
      ...foot,
    ],
    maxScroll,
  };
}

/** A run of spaces this long, or of blank lines this many, is shown as its count: blank on screen, it could push the rest out of view. */
const LONG_SPACE_RUN = 8;
const LONG_BLANK_RUN = 2;

/**
 * What draws as blank, or as nothing at all, on a line: a space of any
 * script, a braille blank, and every default-ignorable code point, such as
 * the Hangul fillers, a combining grapheme joiner or a variation selector,
 * which measure as no width and so pack many into one row, or break a run of
 * spaces short of a count without a mark on screen. Those that are format
 * characters were already shown as their code by {@link visible}.
 */
const BLANK = '[\\p{Zs}\\u2800\\p{Default_Ignorable_Code_Point}]';
const LONG_BLANK = new RegExp(`${BLANK}{${LONG_SPACE_RUN},}`, 'gu');
const BLANK_LINE = new RegExp(`^${BLANK}*$`, 'u');
/** One that is not an ASCII space: a reader would take it for one, and it makes another command. */
const ODD_BLANK = new RegExp(`(?! )${BLANK}`, 'gu');

/**
 * An approval request's subject as the card's lines: every character a
 * reader cannot see shown as its code ({@link visible}), a long run of spaces
 * as `<N spaces>` (`<N blanks>` if any is not an ASCII space), a run of blank
 * lines as `<N blank lines>`, and any other blank that is not an ASCII space
 * as its code too.
 */
function approvalSubject(subject: string): string[] {
  const lines = visible(subject)
    .replace(LONG_BLANK, (run) => {
      const length = [...run].length;
      return /^ +$/.test(run) ? `<${length} spaces>` : `<${length} blanks>`;
    })
    .split('\n');
  const shown: string[] = [];
  for (let at = 0; at < lines.length;) {
    let end = at;
    while (end < lines.length && BLANK_LINE.test(lines[end])) end++;
    const blanks = end - at;
    if (blanks >= LONG_BLANK_RUN) shown.push(`<${blanks} blank lines>`);
    else if (blanks > 0) shown.push(...lines.slice(at, end));
    if (end < lines.length) shown.push(lines[end]);
    at = end + 1;
  }
  return shown.map((line) => line.replace(ODD_BLANK, (char) => `<U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}>`));
}

/** How far the approval card's body can scroll at the size it is about to be painted. */
export function approvalScrollMax(state: TuiState): number {
  const overlay = state.overlay;
  return overlay?.kind === 'approval' ? approvalLayout(state, overlay.request, 0, bodyRows(state), state.cols).maxScroll : 0;
}

/**
 * A picker's explanation (an escalation's guide, #505) as it reads at this
 * size: each paragraph wrapped to the frame, a lead word hanging its
 * continuation lines, and the slice `scroll` has in view. Nothing is cut: what
 * does not fit scrolls.
 */
export function explainLayout(explain: PickerExplain, scroll: number, rows: number, cols: number): HelpLayout & { shown: string[] } {
  const inner = Math.max(1, cols - 2);
  const hang = Math.min(2, Math.max(0, inner - 8));
  const paragraph = ({ lead, text }: PickerExplain['lines'][number]): string[] => {
    if (!lead) return wrap(text, inner);
    return wrap(`${lead} ${text}`, Math.max(1, inner - hang)).map((line, i) => (i === 0 ? line : `${' '.repeat(hang)}${line}`));
  };
  // A lead marks a bullet of the list above it: only the paragraphs without one stand apart.
  const lines = explain.lines.flatMap((line, i) => [...(i > 0 && !line.lead ? [''] : []), ...paragraph(line)]);
  // One row for the frame's title, one for the footer.
  const room = Math.max(1, rows - 2);
  const maxScroll = Math.max(0, lines.length - room);
  const at = Math.min(Math.max(0, scroll), maxScroll);
  return { lines, room, maxScroll, shown: lines.slice(at, at + room) };
}

/** How far the open explanation can scroll at the size it is about to be painted. */
export function explainScrollMax(state: TuiState): number {
  const explain = state.overlay?.kind === 'picker' ? state.overlay.picker.explain : undefined;
  return explain ? explainLayout(explain, 0, bodyRows(state), state.cols).maxScroll : 0;
}

/** How far the help sheet can scroll at the size it is about to be painted. */
export function helpScrollMax(state: TuiState): number {
  const sheet = state.overlay?.kind === 'help' ? state.overlay.sheet : undefined;
  return helpLayout(bodyRows(state), state.cols, sheet, listingContext(state), state.child !== null).maxScroll;
}
