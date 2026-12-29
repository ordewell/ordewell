import type { Escalation, RunTask } from '@ordewell/core';
import { runTask } from './fixtures';

/**
 * Three made-up plans the graph is drawn and timed with: a library moving its
 * catalogue. The large one has the shape of a long session: hundreds of
 * finished tasks that waited for nothing, and about twenty to go in seven
 * chains.
 */
export interface MadeUpPlan { goal: string; tasks: RunTask[]; escalations: Escalation[] }

export const PLAN_NOW = Date.parse('2026-06-10T14:00:00.000Z');
const MINUTE = 60_000;

const RUNNERS = [['claude-code', 'opus', 'Opus'], ['codex', 'gpt-5.5', 'GPT-5.5'], ['opencode', 'kimi-k2.6', 'Kimi K2.6']] as const;
const VERBS = ['Move', 'Check', 'Index', 'Clean up', 'Translate', 'Print', 'Describe', 'Sort', 'Back up', 'Compare', 'Label', 'Export', 'Test', 'Document', 'Shorten', 'Link', 'Count', 'Review', 'Rename', 'Speed up', 'Archive', 'Restore', 'Measure', 'Simplify', 'Correct'];
const THINGS = ['the shelf labels', 'the author pages', 'the loan history', 'the reading lists', 'the opening hours', 'the map of the building', 'the picture books', 'the lost items', 'the reserve queue', 'the late notices', 'the member cards', 'the search page', 'the subject tree', 'the old scans', 'the newspapers', 'the audio books', 'the branch pages', 'the visitor counts', 'the gift books', 'the room calendar', 'the barcodes', 'the cover images', 'the summaries', 'the language filter', 'the staff notes', 'the donation form', 'the event posters', 'the print queue', 'the help pages', 'the yearly report'];

const at = (minutes: number): string => new Date(PLAN_NOW + minutes * MINUTE).toISOString();
const id = (order: number): string => `t${order}`;

function attempt(from: number, to?: number): Pick<RunTask, 'attempted' | 'attemptUsage'> {
  return { attempted: true, attemptUsage: [{ attempt: 1, runner: 'claude-code', startedAt: at(from), ...(to === undefined ? {} : { endedAt: at(to) }), wallTimeMs: ((to ?? 0) - from) * MINUTE, totals: {}, byModel: [] }] };
}

function task(order: number, title: string, after: readonly number[] = [], over: Partial<RunTask> = {}): RunTask {
  const [runner, modelId, modelLabel] = RUNNERS[order % 3]!;
  const ai = (over.type ?? 'ai') === 'ai';
  return runTask({
    id: id(order), order, title, type: 'ai', dependencies: after.map(id), prompt: `${title}.`,
    ...(ai ? { assignedRunner: runner, assignedModel: { modelId, modelLabel } } : { assignedRunner: undefined, assignedModel: undefined }), ...over,
  });
}

const done = (from: number, to: number): Partial<RunTask> => ({ status: 'completed', ...attempt(from, to) });
const running = (from: number): Partial<RunTask> => ({ status: 'in_progress', ...attempt(from) });
const asks = (from: number, checkpoint: string): Partial<RunTask> => ({ status: 'awaiting_user', awaitingReason: 'checkpoint', checkpoint, ...attempt(from) });
/** A script keeps no times: only an agent's attempt does. */
const scriptRuns: Partial<RunTask> = { status: 'in_progress', attempted: true };
const script = (command: string): Partial<RunTask> => ({ type: 'script', script: command });

function question(of: RunTask): Escalation {
  return {
    id: `checkpoint:${of.id}:1`, kind: 'checkpoint', task: { id: of.id, ref: `#${of.order}`, title: of.title }, attempt: 1, reason: `Checkpoint: ${of.checkpoint}`,
    options: [{ id: 'approve', label: 'Approve' }, { id: 'reject', label: 'Reject' }],
  };
}

function made(goal: string, tasks: RunTask[]): MadeUpPlan {
  return { goal, tasks, escalations: tasks.filter((t) => t.awaitingReason === 'checkpoint').map(question) };
}

/** Finished work, `days` long, three at a time; every ninth goes on from the one before it. */
function finished(count: number, days: number): RunTask[] {
  const step = (days * 24 * 60) / count;
  return Array.from({ length: count }, (_, i) => {
    const order = i + 1;
    const from = -days * 24 * 60 + i * step;
    const title = `${VERBS[i % VERBS.length]} ${THINGS[(i * 7 + Math.floor(i / VERBS.length)) % THINGS.length]}`;
    if (i % 97 === 50) return task(order, title, [], { status: 'skipped', skipReason: 'no longer needed' });
    return task(order, title, i % 9 === 8 ? [order - 1] : [], done(from, from + Math.min(step * 2.6, 95)));
  });
}

/** 20 tasks: a morning's work, a third of it over. */
export function smallPlan(): MadeUpPlan {
  return made('Let readers reserve a book online', [
    task(1, 'List how a book is reserved today', [], done(-190, -176)),
    task(2, 'Draw the reservation page', [1], done(-175, -150)),
    task(3, 'Store reservations beside the loans', [1], done(-174, -128)),
    task(4, 'Read who is allowed to reserve', [1], done(-170, -160)),
    task(5, 'Build the reservation page', [2, 3], done(-126, -80)),
    task(6, 'Refuse a second reservation of one book', [3, 4], done(-125, -98)),
    task(7, 'Write the pick-up letter', [], done(-120, -110)),
    task(8, 'How long should a book be held?', [3], asks(-26, 'A held book blocks the next reader. Hold it for three days, or for a week?')),
    task(9, 'Show the place in the queue', [5], running(-34)),
    task(10, 'Tell a reader when the book is there', [6, 7], running(-18)),
    task(11, 'Test the page with a screen reader', [5], running(-7)),
    task(12, 'Give a held book back to the shelf', [8]),
    task(13, 'Warn a day before the hold ends', [12]),
    task(14, 'Let a reader cancel', [9]),
    task(15, 'Move the queue up after a cancel', [14]),
    task(16, 'Send the letter by email too', [10]),
    task(17, 'Reserve from the phone page', [11, 9]),
    task(18, 'Count reservations for the yearly report', [15]),
    task(19, 'Write the help page'),
    task(20, 'Review the whole change', [], { dependencies: ['*'] }),
  ]);
}

/** 150 tasks in the middle of the work: 70 over, five running, and 75 to go that hang together in wide branches. */
export function middlePlan(): MadeUpPlan {
  const tasks = finished(70, 2);
  const open: Partial<RunTask>[] = [running(-52), running(-31), asks(-14, 'Two shelves share one code. Rename the older one?'), running(-22), running(-9), running(-3)];
  const roots = open.map((over, i) => task(71 + i, `${VERBS[(i * 5) % 25]} ${THINGS[(i * 11 + 3) % 30]} in the new catalogue`, [20 + i * 3, 21 + i * 3], over));
  tasks.push(...roots);
  // Each area goes on from its root: two or three branches, that meet again every few steps.
  for (let order = 77; order <= 149; order += 1) {
    const area = (order - 77) % 6;
    const step = Math.floor((order - 77) / 6);
    const before = step === 0 ? 71 + area : order - 6;
    const after = step > 0 && step % 3 === 0 && area % 2 === 1 ? [before, order - 7] : step > 1 && step % 4 === 1 ? [order - 12] : [before];
    tasks.push(task(order, `${VERBS[(order * 3) % 25]} ${THINGS[(order * 7) % 30]} in the new catalogue`, after));
  }
  tasks.push(task(150, 'Read the new catalogue from end to end', [], { dependencies: ['*'] }));
  return made('Move the catalogue to the new system', tasks);
}

/** 750 tasks: 729 over, 21 to go: seven chains and a last review of everything. */
export function largePlan(): MadeUpPlan {
  const tasks = finished(729, 24);
  const late = (order: number, from: number, to: number, after: number[] = []): void => { tasks[order - 1] = task(order, tasks[order - 1]!.title, after, done(from, to)); };
  // What the open chains went on from.
  late(690, -900, -840); late(701, -830, -760, [690]); late(702, -825, -700, [690]); late(706, -690, -640, [701, 702]);
  late(711, -600, -560); late(712, -590, -540, [711]); late(715, -500, -470); late(718, -460, -420, [715]); late(720, -410, -370, [718]);
  late(724, -300, -262); late(725, -280, -230); late(727, -200, -150, [724, 725]); late(728, -140, -95);
  tasks[728] = task(729, 'Set how long a search page is kept', [731]);
  tasks.push(
    task(730, 'Load the catalogue of 1998 to 2012', [712], { ...script('node scripts/load.mjs --years 1998-2012'), ...scriptRuns }),
    task(731, 'Watch the search index for a day', [720], { ...script('node scripts/watch-index.mjs --hours 24'), ...scriptRuns }),
    task(732, 'Move loans to the new ledger', [706], running(-48)),
    task(733, 'Rework how a reading room is booked', [728], { type: 'delegated', goal: 'A reader books a room in one step', ...running(-131), delegation: { tasks: { completed: 9, running: 2, waiting: 0, pending: 3, failed: 0, skipped: 0 }, tokens: { budget: 2_000_000, left: 900_000 } } }),
    task(734, 'Merge authors that are in twice', [727], asks(-23, '38 authors look the same but have other birth years. Merge them, or leave them for a librarian?')),
    task(735, 'Write the report of what could not be moved', [], running(-12)),
    task(736, 'Check the report', [735], { loop: { body: ['t737'], maxRounds: 3 }, loopRound: 2 }),
    task(737, 'Mend what the check found', [], { status: 'completed', ...attempt(-40, -14) }),
    task(738, 'Publish the report', [736]),
    task(739, 'Check every merged author page', [734]),
    task(740, 'Send readers from old author pages to new ones', [739]),
    task(741, 'Build the late notices on the ledger', [732]),
    task(742, 'Compare a week of notices, old and new', [741]),
    task(743, 'Send notices from the new system', [742]),
    task(744, 'Take the old notice job out', [743]),
    task(745, 'Book a room with a screen reader', [733]),
    task(746, 'Count every record against the old system', [730], script('node scripts/count.mjs --compare')),
    task(747, 'Load the catalogue of 2013 to today', [746], script('node scripts/load.mjs --years 2013-2026')),
    task(748, 'Put the new search on the public site', [728], { mergeGate: ['t728'] }),
    task(749, 'Tell the branches about the new search', [748]),
    task(750, 'Review the whole move', [], { dependencies: ['*'] }),
  );
  tasks[727] = { ...tasks[727]!, isolation: { state: 'integrated', branch: 'ordewell/task', worktree: '/work/task', repos: ['.'] } as unknown as RunTask['isolation'] };
  return made('Move the library to the new catalogue', tasks);
}
