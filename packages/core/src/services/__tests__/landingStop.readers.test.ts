import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTask, type Task, type Verdict } from '../../models/Task';
import { RUN_SETTINGS_DEFAULTS } from '../SettingsService';
import { RunSupervision, type RunSupervisionHost } from '../RunSupervision';
import { runHeldDetail, runHolds } from '../runHolds';
import { taskReport } from '../taskReport';
import { makeSession, showsWaits, testWorkspace } from './sessionTestKit';

/**
 * Every cause a passed task's landing waits for, against every reader that
 * words it: the run's holds, the supervisor's event, a task's report, the
 * inbox, and the answers of the command seam. Whole texts, so a change to what
 * one of them says of one cause shows here.
 */

type Marks = Pick<Verdict, 'landingCutShort' | 'undeclaredWrites' | 'lostSnapshotWrites'>;

const waiting = (marks: Marks, over: Partial<Task> = {}): Task => ({
  ...createTask({ id: 't1', order: 1, title: 'Parser', prompt: 'do it', assignedRunner: 'claude-code', taskMode: 'acceptEdits', status: 'awaiting_user' }),
  awaitingReason: 'landing-failed',
  verdict: { outcome: 'pass', reason: 'done', checks: [], decidedAt: '2026-12-01T00:00:00Z', ...marks },
  ...over,
});

const sessions: ReturnType<typeof makeSession>[] = [];
afterEach(() => {
  for (const session of sessions.splice(0)) session.destroy();
});

function sessionOf(marks: Marks) {
  const session = makeSession();
  sessions.push(session);
  const now = '2026-12-01T00:00:00Z';
  session.loadPlan({ tasks: [waiting(marks)], generatedAt: now, status: 'approved', runners: ['claude-code'], lastUpdated: now }, 'goal', testWorkspace, { persist: false });
  // A landing tried again stops on the same repos, or on git's refusal where the marks name none.
  vi.spyOn(session['orchestrator']['runs'], 'undeclaredWritesOf').mockReturnValue(marks.undeclaredWrites);
  vi.spyOn(session['orchestrator']['runs'], 'lostSnapshotWritesOf').mockReturnValue(marks.lostSnapshotWrites);
  showsWaits(session);
  return session;
}

const holds = (marks: Marks): string => {
  const [{ hold }] = runHolds([waiting(marks)], new Map());
  return `${JSON.stringify(hold)} ${runHeldDetail([{ taskId: 't1', hold, holdsBack: 0 }], () => 'one', () => 'Ordewell')}`;
};

function event(marks: Marks): unknown {
  const host = { landingError: () => 'no identity', userSettings: () => ({ ...RUN_SETTINGS_DEFAULTS }), plan: () => ({}) } as unknown as RunSupervisionHost;
  return new RunSupervision(host)['settledEvent'](waiting(marks));
}

const inbox = (marks: Marks): string => {
  const [entry] = sessionOf(marks).escalations();
  return `${entry.reason} [${entry.options.map((o) => o.id).join(', ')}]`;
};

const refusal = async (marks: Marks): Promise<string | undefined> => (await sessionOf(marks).execute({ command: 'run_task', task: '1' }, { kind: 'planner-turn' })).message;

const landedAgain = async (marks: Marks): Promise<string | undefined> => (await sessionOf(marks).execute({ command: 'retry_task', task: '1', from: 'session' }, { kind: 'user' })).message;

async function resumed(marks: Marks): Promise<string[]> {
  const outcome = await sessionOf(marks).execute({ command: 'resume_run' }, { kind: 'user' });
  const left = outcome.ok && outcome.payload?.kind === 'resume' ? outcome.payload.result.left : [];
  return left.map((l) => `${l.reason}${l.retryOnly ? ' [retry only]' : ''}`);
}

async function readersOf(marks: Marks) {
  return {
    holds: holds(marks),
    event: event(marks),
    report: taskReport(waiting(marks), undefined),
    delegated: taskReport(waiting(marks, { type: 'delegated' }), undefined),
    inbox: inbox(marks),
    refusal: await refusal(marks),
    landedAgain: await landedAgain(marks),
    resumed: await resumed(marks),
  };
}

/*
 * A mark of a landing Ordewell stopped before can stand beside a later stop:
 * a crash between a conflict's save and its task's leaves the mark on a
 * conflicted record, and the landing its resolver brings can stop again. The
 * readers differ there. Undeclared and lost writes never stand together: one
 * landing records one of them, and each landing drops the last one's.
 */
const TABLE: [string, Marks, Awaited<ReturnType<typeof readersOf>>][] = [
  ['git refused it', {}, {
    holds: '{"kind":"waiting","reason":"landing-failed"} the run is idle: nothing is running and nothing can start. Task one is waiting on a landing git refused, and holds back no other task.',
    event: { kind: 'landing_failed', taskId: 't1', detail: 'no identity' },
    report: 'It passed, but git refused to land its work, which is kept: once what git refused is fixed, retry_task from "session" lands its kept work without redoing it.\nIt printed nothing.',
    delegated: 'It passed, but git refused to land its work, which is kept.\nIt printed nothing.',
    inbox: 'It passed, but git refused to land its work, which is kept. Fix what git said, then land it. [land, retry, skip, complete]',
    refusal: 'Task #1 "Parser" passed, and waits to land the work git refused. Once git can commit, land its kept work with retry_task from "session"; it runs nothing again.',
    landedAgain: 'Task #1 "Parser"\'s kept work still did not land: git refused it again. Once git can commit, land its work: it runs nothing again.',
    resumed: ['Its kept work still did not land: git refused it again. Open it to see why, then land it again or retry it.'],
  }],
  ['Ordewell was stopped first', { landingCutShort: true }, {
    holds: '{"kind":"waiting","reason":"landing-failed","cutShort":true} the run is idle: nothing is running and nothing can start. Task one is waiting on a landing Ordewell stopped before, its work kept, and holds back no other task.',
    event: { kind: 'landing_failed', taskId: 't1', cutShort: true },
    report: 'It passed, but Ordewell stopped before its work landed, which is kept: retry_task from "session" lands its kept work without redoing it.\nIt printed nothing.',
    delegated: 'It passed, but Ordewell stopped before its work landed, which is kept.\nIt printed nothing.',
    inbox: 'It passed, but Ordewell stopped before its work landed, and the work is kept. Land it now. [land, retry, skip, complete]',
    refusal: 'Task #1 "Parser" passed, and waits to land its kept work: Ordewell stopped before its work landed. Once git can commit, land its kept work with retry_task from "session"; it runs nothing again.',
    landedAgain: 'Task #1 "Parser"\'s kept work still did not land: git refused it again. Once git can commit, land its work: it runs nothing again.',
    resumed: ['Its kept work still did not land: git refused it again. Open it to see why, then land it again or retry it.'],
  }],
  ['it wrote a repo it did not declare', { undeclaredWrites: ['web'] }, {
    holds: '{"kind":"waiting","reason":"landing-failed","undeclared":["web"]} the run is idle: nothing is running and nothing can start. Task one is waiting on its kept work, which did not land: it wrote web, which is not among its repos, and holds back no other task.',
    event: { kind: 'landing_failed', taskId: 't1', undeclared: ['web'] },
    report: 'It passed, but it wrote web, which is not among its repos, so none of its work landed. The work is kept; once its repos include web, retry_task from "session" lands its kept work without redoing it.\nIt printed nothing.',
    delegated: 'It passed, but it wrote web, which is not among its repos, so none of its work landed. The work is kept.\nIt printed nothing.',
    inbox: 'It passed, but it wrote web, which is not among its repos, so none of its work landed. The work is kept: add it to its repos, then land it. [land, retry, skip, complete]',
    refusal: 'Task #1 "Parser" passed, and waits to land its kept work: it wrote web, which is not among its repos. Once git can commit, land its kept work with retry_task from "session"; it runs nothing again.',
    landedAgain: 'Task #1 "Parser"\'s kept work still did not land: it wrote web, which is not among its repos. Once its repos include web, land its work: it runs nothing again.',
    resumed: ['Its kept work still did not land: it wrote web, which is not among its repos. Once its repos include web, land its work: it runs nothing again.'],
  }],
  ['a snapshot write was lost', { lostSnapshotWrites: ['web'] }, {
    holds: '{"kind":"waiting","reason":"landing-failed","snapshotWritten":["web"]} the run is idle: nothing is running and nothing can start. Task one is waiting on a retry, none of its work landed: the run\'s read-only snapshot of web was written while it read it, by it or by another task that read it too, and holds back no other task.',
    event: { kind: 'landing_failed', taskId: 't1', snapshotWritten: ['web'] },
    report: 'It passed, but the run\'s read-only snapshot of web was written while it read it, by it or by another task that read it too, so none of its work landed. That write is gone: retry_task from "fresh" runs it again on the run\'s start there.\nIt printed nothing.',
    delegated: 'It passed, but the run\'s read-only snapshot of web was written while it read it, by it or by another task that read it too, so none of its work landed. That write is gone.\nIt printed nothing.',
    inbox: 'It passed, but the run\'s read-only snapshot of web was written while it read it, by it or by another task that read it too, so none of its work landed. That write is gone: retry it, and it reads the run\'s start there. [retry, skip, complete]',
    refusal: 'Task #1 "Parser" passed, and waits on a retry, none of its work landed: the run\'s read-only snapshot of web was written while it read it, by it or by another task that read it too. Once git can commit, land its kept work with retry_task from "session"; it runs nothing again.',
    landedAgain: 'Task #1 "Parser"\'s kept work still did not land: the run\'s read-only snapshot of web was written while it read it, by it or by another task that read it too. That write is gone, and landing again brings none of it back: retry it fresh.',
    resumed: ['Its kept work still did not land: the run\'s read-only snapshot of web was written while it read it, by it or by another task that read it too. That write is gone, and landing again brings none of it back: retry it fresh. [retry only]'],
  }],
  ['Ordewell was stopped first, then an undeclared repo', { landingCutShort: true, undeclaredWrites: ['web'] }, {
    holds: '{"kind":"waiting","reason":"landing-failed","cutShort":true} the run is idle: nothing is running and nothing can start. Task one is waiting on a landing Ordewell stopped before, its work kept, and holds back no other task.',
    event: { kind: 'landing_failed', taskId: 't1', cutShort: true },
    report: 'It passed, but Ordewell stopped before its work landed, which is kept: retry_task from "session" lands its kept work without redoing it.\nIt printed nothing.',
    delegated: 'It passed, but Ordewell stopped before its work landed, which is kept.\nIt printed nothing.',
    inbox: 'It passed, but Ordewell stopped before its work landed, and the work is kept. Land it now. [land, retry, skip, complete]',
    refusal: 'Task #1 "Parser" passed, and waits to land its kept work: it wrote web, which is not among its repos. Once git can commit, land its kept work with retry_task from "session"; it runs nothing again.',
    landedAgain: 'Task #1 "Parser"\'s kept work still did not land: it wrote web, which is not among its repos. Once its repos include web, land its work: it runs nothing again.',
    resumed: ['Its kept work still did not land: it wrote web, which is not among its repos. Once its repos include web, land its work: it runs nothing again.'],
  }],
  ['Ordewell was stopped first, then a lost write', { landingCutShort: true, lostSnapshotWrites: ['web'] }, {
    holds: '{"kind":"waiting","reason":"landing-failed","cutShort":true} the run is idle: nothing is running and nothing can start. Task one is waiting on a landing Ordewell stopped before, its work kept, and holds back no other task.',
    event: { kind: 'landing_failed', taskId: 't1', cutShort: true },
    report: 'It passed, but Ordewell stopped before its work landed, which is kept: retry_task from "session" lands its kept work without redoing it.\nIt printed nothing.',
    delegated: 'It passed, but Ordewell stopped before its work landed, which is kept.\nIt printed nothing.',
    inbox: 'It passed, but the run\'s read-only snapshot of web was written while it read it, by it or by another task that read it too, so none of its work landed. That write is gone: retry it, and it reads the run\'s start there. [retry, skip, complete]',
    refusal: 'Task #1 "Parser" passed, and waits on a retry, none of its work landed: the run\'s read-only snapshot of web was written while it read it, by it or by another task that read it too. Once git can commit, land its kept work with retry_task from "session"; it runs nothing again.',
    landedAgain: 'Task #1 "Parser"\'s kept work still did not land: the run\'s read-only snapshot of web was written while it read it, by it or by another task that read it too. That write is gone, and landing again brings none of it back: retry it fresh.',
    resumed: ['Its kept work still did not land: the run\'s read-only snapshot of web was written while it read it, by it or by another task that read it too. That write is gone, and landing again brings none of it back: retry it fresh. [retry only]'],
  }],
];

describe('what each reader says of a landing that waits', () => {
  it.each(TABLE)('%s', async (_cause, marks, said) => {
    expect(await readersOf(marks)).toEqual(said);
  });
});
