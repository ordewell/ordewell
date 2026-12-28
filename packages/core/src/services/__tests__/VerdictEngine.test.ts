import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { VerdictEngine, IDLE_TIMEOUT_MS, SCRIPT_SILENCE_MS } from '../VerdictEngine';
import { createTask, type Task, type Verdict } from '../../models/Task';
import { FakeRunnerSession, flushMicrotasks } from '../../testing';

const buildTask = (extra: Partial<Task> = {}): Task =>
  createTask({ id: 't1', title: 'do thing', taskMode: 'build', ...extra });

function fakeSession(initialOutput = '') {
  const session = new FakeRunnerSession();
  session.output = initialOutput;
  return Object.assign(session, {
    onOutput: vi.fn(session.onOutput.bind(session)),
    onExit: vi.fn(session.onExit.bind(session)),
    kill: vi.fn(session.kill.bind(session)),
    emit: session.emitOutput.bind(session),
    exit: session.emitExit.bind(session),
  });
}

describe('VerdictEngine', () => {
  describe('watch', () => {
    it('attaches to the session (registers onOutput and onExit callbacks)', async () => {
      const engine = new VerdictEngine();
      const session = fakeSession();
      engine.watch(buildTask(), session);

      expect(session.onOutput).toHaveBeenCalledTimes(1);
      expect(session.onExit).toHaveBeenCalledTimes(1);
    });

    it('fails a clean exit with no task_complete call', async () => {
      const engine = new VerdictEngine();
      const verdicts: { taskId: string; outcome: string }[] = [];
      engine.onVerdict((taskId, verdict) => verdicts.push({ taskId, outcome: verdict.outcome }));
      const session = fakeSession('all good');

      engine.watch(buildTask(), session);
      session.exit(0);
      await vi.waitFor(() => expect(verdicts).toHaveLength(1));

      expect(verdicts[0].outcome).toBe('fail');
      expect(verdicts[0].taskId).toBe('t1');
    });

    it('fails on a non-zero exit code', async () => {
      const engine = new VerdictEngine();
      const verdicts: { outcome: string; reason: string }[] = [];
      engine.onVerdict((_id, verdict) => verdicts.push({ outcome: verdict.outcome, reason: verdict.reason }));
      const session = fakeSession();

      engine.watch(buildTask(), session);
      session.exit(1);
      await vi.waitFor(() => expect(verdicts[0]?.outcome).toBe('fail'));

      expect(verdicts[0].reason).toMatch(/code 1/);
    });

    it('normalizes a null exit code to 0 but still requires a task_complete call', async () => {
      const engine = new VerdictEngine();
      const verdicts: { outcome: string }[] = [];
      engine.onVerdict((_id, verdict) => verdicts.push({ outcome: verdict.outcome }));
      const session = fakeSession();

      engine.watch(buildTask(), session);
      session.exit(null as unknown as number);
      await vi.waitFor(() => expect(verdicts[0]?.outcome).toBe('fail'));
    });

  });

  describe('the checkpoint tool (ADR-0022, V5)', () => {
    function watched() {
      const engine = new VerdictEngine();
      const raised: Array<{ taskId: string; summary: string }> = [];
      engine.onCheckpoint((taskId, summary) => raised.push({ taskId, summary }));
      const session = new FakeRunnerSession();
      const attempt = engine.watch(buildTask(), session);
      return { engine, raised, session, attempt };
    }

    it('raises a checkpoint event, and settles with continue on approve', async () => {
      const { engine, raised, session } = watched();

      const answer = session.callCheckpoint('  Drop the table?  ');
      expect(raised).toEqual([{ taskId: 't1', summary: 'Drop the table?' }]);

      engine.approveCheckpoint('t1');
      await expect(answer).resolves.toEqual({ kind: 'continue' });
      expect(session.written).toEqual([]);
    });

    it('settles with the reason on reject, writing nothing into the session', async () => {
      const { engine, session } = watched();

      const answer = session.callCheckpoint('Drop the table?');
      engine.rejectCheckpoint('t1', 'keep the data');

      await expect(answer).resolves.toEqual({ kind: 'rejected', reason: 'keep the data' });
      expect(session.written).toEqual([]);
    });

    it('is withdrawn when the attempt is cleared for a retry', async () => {
      const { engine, session } = watched();

      const answer = session.callCheckpoint('Drop the table?');
      engine.clear(buildTask());

      await expect(answer).resolves.toMatchObject({ kind: 'withdrawn' });
    });

    it('is withdrawn when the verdict settles the attempt', async () => {
      const { engine, session, attempt } = watched();

      const answer = session.callCheckpoint('Drop the table?');
      engine.signalComplete('t1', attempt, { status: 'failed', summary: 'x', reason: 'gave up' });

      await expect(answer).resolves.toMatchObject({ kind: 'withdrawn' });
    });

    it('is withdrawn when the verifier is reset', async () => {
      const { engine, session } = watched();

      const answer = session.callCheckpoint('Drop the table?');
      engine.reset();

      await expect(answer).resolves.toMatchObject({ kind: 'withdrawn' });
    });

    it('refuses a call from an attempt that is no longer the task\'s current one', async () => {
      const { engine, raised, session } = watched();
      engine.watch(buildTask(), new FakeRunnerSession('s2'));

      await expect(session.callCheckpoint('late')).resolves.toMatchObject({ kind: 'withdrawn' });
      expect(raised).toEqual([]);
    });

    it('refuses a second call while one still waits, leaving the first to be answered', async () => {
      const { engine, raised, session } = watched();

      const first = session.callCheckpoint('first');
      await expect(session.callCheckpoint('second')).resolves.toMatchObject({ kind: 'withdrawn' });
      engine.approveCheckpoint('t1');

      await expect(first).resolves.toEqual({ kind: 'continue' });
      expect(raised).toHaveLength(1);
    });

    it('is withdrawn when its call goes away, telling the host nothing is left to answer', async () => {
      const { engine, session } = watched();
      const withdrawn: string[] = [];
      engine.onCheckpointWithdrawn((taskId) => withdrawn.push(taskId));
      const gone = new AbortController();

      const answer = session.callCheckpoint('Drop the table?', gone.signal);
      gone.abort();

      await expect(answer).resolves.toMatchObject({ kind: 'withdrawn' });
      expect(withdrawn).toEqual(['t1']);
      engine.approveCheckpoint('t1');
      expect(session.written).toEqual([]);
    });

    it('asks again after a withdrawn call', async () => {
      const { engine, session } = watched();
      const gone = new AbortController();
      void session.callCheckpoint('first', gone.signal);
      gone.abort();

      const second = session.callCheckpoint('second');
      engine.approveCheckpoint('t1');

      await expect(second).resolves.toEqual({ kind: 'continue' });
    });

    it('approveCheckpoint is a no-op for unknown task', () => {
      const engine = new VerdictEngine();
      engine.approveCheckpoint('no-such-task');
    });

    it('rejectCheckpoint is a no-op for unknown task', () => {
      const engine = new VerdictEngine();
      engine.rejectCheckpoint('no-such-task', 'nope');
    });
  });

  describe('task_complete (ADR-0022)', () => {
    function watched() {
      const engine = new VerdictEngine();
      const verdicts: Array<{ taskId: string; verdict: Verdict }> = [];
      engine.onVerdict((taskId, verdict) => verdicts.push({ taskId, verdict }));
      const session = new FakeRunnerSession();
      const attempt = engine.watch(buildTask(), session);
      return { engine, verdicts, session, attempt };
    }

    it('passes on a done call, with the call named as the evidence', () => {
      const { verdicts, session } = watched();

      session.reportComplete({ status: 'done', summary: 'Added the endpoint.' });

      expect(verdicts).toHaveLength(1);
      expect(verdicts[0].taskId).toBe('t1');
      expect(verdicts[0].verdict.outcome).toBe('pass');
      expect(verdicts[0].verdict.checks.map((c) => [c.name, c.passed, c.skipped])).toEqual([
        ['task_complete', true, false],
      ]);
    });

    it('fails a blocked or failed call with the runner\'s reason', () => {
      for (const status of ['blocked', 'failed'] as const) {
        const { verdicts, session } = watched();

        session.reportComplete({ status, summary: 'Stopped early.', reason: 'the API key is missing' });

        expect(verdicts).toHaveLength(1);
        expect(verdicts[0].verdict.outcome).toBe('fail');
        expect(verdicts[0].verdict.reason).toContain(status);
        expect(verdicts[0].verdict.reason).toContain('the API key is missing');
      }
    });

    it('ignores a call for an attempt that is no longer the task\'s current one', () => {
      const { engine, verdicts, attempt } = watched();
      const next = engine.watch(buildTask(), new FakeRunnerSession('s2'));

      engine.signalComplete('t1', attempt, { status: 'done', summary: 'old' });
      expect(verdicts).toEqual([]);

      engine.signalComplete('t1', next, { status: 'done', summary: 'new' });
      expect(verdicts).toHaveLength(1);
    });

    it('ignores a call after the attempt was cleared', () => {
      const { engine, verdicts, session } = watched();
      engine.clear(buildTask());

      session.reportComplete({ status: 'done', summary: 'late' });

      expect(verdicts).toEqual([]);
    });

    it('gives one verdict when a second call follows the first, and none on the exit after', () => {
      const { verdicts, session } = watched();

      session.reportComplete({ status: 'blocked', summary: 'x', reason: 'needs a decision' });
      session.reportComplete({ status: 'done', summary: 'changed my mind' });
      session.emitExit(0);

      expect(verdicts.map((v) => v.verdict.outcome)).toEqual(['fail']);
    });

    it('explains a failure reported without a reason by the summary\'s first paragraph', () => {
      const { verdicts, session } = watched();

      session.reportComplete({ status: 'failed', summary: 'FAILED: check.py needs a marker no task can create.\n\nFindings:\n- /proc is read-only.' });

      expect(verdicts[0].verdict.reason).toBe('The runner reported the task failed: FAILED: check.py needs a marker no task can create.');
    });

    it('fails an exit with no call, in the user\'s words, with the missing call and the exit code in its checks', () => {
      const { verdicts, session } = watched();

      session.emitOutput('All done!\n');
      session.emitExit(0);

      expect(verdicts.map((v) => v.verdict.outcome)).toEqual(['fail']);
      expect(verdicts[0].verdict.reason).toBe('The runner stopped before reporting the task done, so nothing it did counts yet. Open its chat to see where it stopped, then retry it.');
      expect(verdicts[0].verdict.checks[0].detail).toContain('task_complete');
      expect(verdicts[0].verdict.checks.map((c) => [c.name, c.passed])).toEqual([
        ['task_complete', false],
        ['exit_code', true],
      ]);
    });

  });

  describe('markComplete', () => {
    it('produces a pass verdict bypassing evidence', () => {
      const engine = new VerdictEngine();
      const verdict = engine.markComplete(buildTask());

      expect(verdict.outcome).toBe('pass');
      expect(verdict.reason).toBe('Manually marked complete by user.');
      expect(verdict.checks).toEqual([
        { name: 'manual', passed: true, skipped: false, detail: 'Task was manually marked complete by the user; no automatic verification was performed.' },
      ]);
      expect(() => new Date(verdict.decidedAt)).not.toThrow();
    });

    it('a stale exit after markComplete adds no verdict to the call\'s', async () => {
      const engine = new VerdictEngine();
      const verdicts: string[] = [];
      engine.onVerdict((_id, v) => verdicts.push(v.outcome));
      const session = new FakeRunnerSession();

      engine.watch(buildTask(), session);
      session.reportComplete({ status: 'done', summary: 'did it' });

      engine.markComplete(buildTask());
      session.emitExit(1);
      await flushMicrotasks();

      expect(verdicts).toEqual(['pass']);
    });
  });

  describe('clear', () => {
    it('a stale exit after clear adds no verdict to the call\'s', async () => {
      const engine = new VerdictEngine();
      const verdicts: string[] = [];
      engine.onVerdict((_id, v) => verdicts.push(v.outcome));
      const session = new FakeRunnerSession();

      const task = buildTask();
      engine.watch(task, session);
      session.reportComplete({ status: 'done', summary: 'did it' });
      engine.clear(task);
      session.emitExit(1);
      await flushMicrotasks();

      expect(verdicts).toEqual(['pass']);
    });
    it('fresh watch after clear still delivers verdict', async () => {
      const engine = new VerdictEngine();
      const verdicts: string[] = [];
      engine.onVerdict((_id, v) => verdicts.push(v.outcome));

      // First session — gets cleared (simulates retry)
      const session1 = fakeSession();
      const task = buildTask({ id: 't1' });
      engine.watch(task, session1);
      engine.clear(task);

      // Second session — fresh watch
      const session2 = new FakeRunnerSession('s2');
      engine.watch(task, session2);
      session2.reportComplete({ status: 'done', summary: 'did it' });
      session2.emitExit(0);
      await vi.waitFor(() => expect(verdicts).toHaveLength(1));

      expect(verdicts[0]).toBe('pass');
    });
  });

  describe('idle detection', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('waits ten minutes: a long build and test run is an ordinary quiet stretch', () => {
      expect(IDLE_TIMEOUT_MS).toBe(10 * 60_000);
    });

    it('sets idleSince after the idle window of no output on a running task', () => {
      const engine = new VerdictEngine();
      const idleEvents: { taskId: string; idleSince: string | null }[] = [];
      engine.onIdleChange((taskId, idleSince) => idleEvents.push({ taskId, idleSince }));
      const session = fakeSession();

      engine.watch(buildTask(), session);
      session.emit('working...');
      expect(engine.getIdleSince('t1')).toBeNull();

      vi.advanceTimersByTime(IDLE_TIMEOUT_MS - 1);
      expect(engine.getIdleSince('t1')).toBeNull();

      vi.advanceTimersByTime(1);

      expect(engine.getIdleSince('t1')).not.toBeNull();
      expect(idleEvents).toHaveLength(1);
      expect(idleEvents[0]).toEqual({ taskId: 't1', idleSince: engine.getIdleSince('t1') });
    });

    // Issue #117: a runner that never printed anything was never flagged, however long it stayed silent.
    it('flags a runner silent from the moment its attempt is watched, and gives no verdict for it', () => {
      const engine = new VerdictEngine();
      const verdicts: Verdict[] = [];
      engine.onVerdict((_id, verdict) => verdicts.push(verdict));
      const session = fakeSession();

      engine.watch(buildTask(), session);
      vi.advanceTimersByTime(IDLE_TIMEOUT_MS - 1);
      expect(engine.getIdleSince('t1')).toBeNull();

      vi.advanceTimersByTime(1);
      expect(engine.getIdleSince('t1')).not.toBeNull();

      vi.advanceTimersByTime(2 * IDLE_TIMEOUT_MS);
      expect(verdicts).toEqual([]);
      expect(session.kill).not.toHaveBeenCalled();
    });

    it('flags a runner silent while it is still starting, with no session to watch', () => {
      const engine = new VerdictEngine();

      engine.starting('t1');
      vi.advanceTimersByTime(IDLE_TIMEOUT_MS);

      expect(engine.getIdleSince('t1')).not.toBeNull();
    });

    it('counts again once the started runner is watched, and stops counting once the attempt is cleared', () => {
      const engine = new VerdictEngine();
      engine.starting('t1');
      vi.advanceTimersByTime(IDLE_TIMEOUT_MS - 1);

      engine.watch(buildTask(), fakeSession());
      vi.advanceTimersByTime(1);
      expect(engine.getIdleSince('t1')).toBeNull();

      engine.clear(buildTask());
      vi.advanceTimersByTime(2 * IDLE_TIMEOUT_MS);
      expect(engine.getIdleSince('t1')).toBeNull();
    });

    it.each([
      ['exits', (session: FakeRunnerSession) => session.emitExit(0)],
      ['reports', (session: FakeRunnerSession) => session.reportComplete({ status: 'done', summary: 'did it' })],
    ])('never flags a runner that %s before it printed anything', (_how, end) => {
      const engine = new VerdictEngine();
      const idleEvents: (string | null)[] = [];
      engine.onIdleChange((_id, idleSince) => idleEvents.push(idleSince));
      const session = new FakeRunnerSession();

      engine.watch(buildTask(), session);
      end(session);
      vi.advanceTimersByTime(2 * IDLE_TIMEOUT_MS);

      expect(engine.getIdleSince('t1')).toBeNull();
      expect(idleEvents).toEqual([]);
    });

    it('never flags a session that had already ended when it was watched', () => {
      const engine = new VerdictEngine();
      const verdicts: string[] = [];
      engine.onVerdict((_id, verdict) => verdicts.push(verdict.outcome));
      const session = new FakeRunnerSession();
      // Its exit already happened, so attaching to it hears that exit at once.
      session.onExit = (cb) => cb(0);

      engine.watch(buildTask(), session);
      vi.advanceTimersByTime(2 * IDLE_TIMEOUT_MS);

      expect(verdicts).toEqual(['fail']);
      expect(engine.getIdleSince('t1')).toBeNull();
    });

    it('clears idleSince when output resumes', () => {
      const engine = new VerdictEngine();
      const idleEvents: (string | null)[] = [];
      engine.onIdleChange((_id, idleSince) => idleEvents.push(idleSince));
      const session = fakeSession();

      engine.watch(buildTask(), session);
      session.emit('working...');
      vi.advanceTimersByTime(IDLE_TIMEOUT_MS);
      expect(engine.getIdleSince('t1')).not.toBeNull();

      session.emit('more output');

      expect(engine.getIdleSince('t1')).toBeNull();
      expect(idleEvents[idleEvents.length - 1]).toBeNull();
    });

    it('leaves no stale timer firing after a retry (clear) once idleSince was set', () => {
      const engine = new VerdictEngine();
      const idleEvents: (string | null)[] = [];
      engine.onIdleChange((_id, idleSince) => idleEvents.push(idleSince));
      const session = fakeSession();
      const task = buildTask();

      engine.watch(task, session);
      session.emit('working...');
      vi.advanceTimersByTime(IDLE_TIMEOUT_MS);
      expect(engine.getIdleSince('t1')).not.toBeNull();

      engine.clear(task); // simulates retry
      expect(engine.getIdleSince('t1')).toBeNull();
      idleEvents.length = 0; // drop the teardown transition recorded by clear()

      vi.advanceTimersByTime(2 * IDLE_TIMEOUT_MS); // well past another idle window

      expect(engine.getIdleSince('t1')).toBeNull();
      expect(idleEvents).toHaveLength(0);
    });

    it('leaves no stale timer firing after a stop (reset) once idleSince was set', () => {
      const engine = new VerdictEngine();
      const idleEvents: (string | null)[] = [];
      engine.onIdleChange((_id, idleSince) => idleEvents.push(idleSince));
      const session = fakeSession();
      const task = buildTask();

      engine.watch(task, session);
      session.emit('working...');
      vi.advanceTimersByTime(IDLE_TIMEOUT_MS);
      expect(engine.getIdleSince('t1')).not.toBeNull();

      engine.reset(); // simulates stop
      expect(engine.getIdleSince('t1')).toBeNull();
      idleEvents.length = 0;

      vi.advanceTimersByTime(2 * IDLE_TIMEOUT_MS);

      expect(engine.getIdleSince('t1')).toBeNull();
      expect(idleEvents).toHaveLength(0);
    });
  });

  describe('a script that may be silent for long (ADR-0057 R4)', () => {
    const HOUR = 60 * 60_000;
    const script = (extra: Partial<Task>): Task => buildTask({ type: 'script', commands: [['gh', 'pr', 'checks', '--watch']], ...extra });
    const quiet = (task: Task) => {
      const engine = new VerdictEngine();
      const flags: Array<number | undefined> = [];
      engine.onIdleChange((_id, idleSince, silentMs) => { if (idleSince) flags.push(silentMs); });
      const session = new FakeRunnerSession();
      engine.watch(task, session);
      return { engine, session, flags };
    };

    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('has two hours of silence, not ten minutes', () => {
      expect(SCRIPT_SILENCE_MS).toBe(2 * HOUR);
    });

    it.each([
      ['a long limit', { outsideCheckout: true, timeoutMs: 6 * HOUR }],
      ['no limit named', { outsideCheckout: true }],
    ])('that works outside the checkout is never flagged, with %s: its own time limit ends it', (_why, extra) => {
      const { engine, session, flags } = quiet(script(extra));

      vi.advanceTimersByTime(20 * HOUR);
      session.emitOutput('still pending\n');
      vi.advanceTimersByTime(20 * HOUR);
      expect(flags).toEqual([]);
      expect(engine.getIdleSince('t1')).toBeFalsy();
    });

    it('is flagged once it has printed nothing for two hours, once, saying how long', () => {
      const { engine, flags } = quiet(script({ timeoutMs: 4 * HOUR }));

      vi.advanceTimersByTime(2 * HOUR - 1);
      expect(flags).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(flags).toEqual([2 * HOUR]);
      expect(engine.getIdleSince('t1')).not.toBeNull();

      vi.advanceTimersByTime(20 * HOUR);
      expect(flags).toEqual([2 * HOUR]);
    });

    it('is flagged only once half of a longer time limit has passed in silence', () => {
      const { flags } = quiet(script({ timeoutMs: 24 * HOUR }));

      vi.advanceTimersByTime(12 * HOUR - 1);
      expect(flags).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(flags).toEqual([12 * HOUR]);
    });

    it('counts its silence from the last line it printed, and is watched again after a flag, for twice as long', () => {
      const { session, flags } = quiet(script({ timeoutMs: 4 * HOUR }));

      vi.advanceTimersByTime(HOUR);
      session.emitOutput('still pending\n');
      vi.advanceTimersByTime(2 * HOUR - 1);
      expect(flags).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(flags).toEqual([2 * HOUR]);

      session.emitOutput('still pending\n');
      vi.advanceTimersByTime(4 * HOUR);
      expect(flags).toEqual([2 * HOUR, 4 * HOUR]);
    });

    it('leaves a script that sets no longer limit on the ten-minute watch, and an AI task too', () => {
      for (const task of [script({}), script({ timeoutMs: IDLE_TIMEOUT_MS }), buildTask()]) {
        const { flags } = quiet(task);
        vi.advanceTimersByTime(IDLE_TIMEOUT_MS);
        expect(flags).toHaveLength(1);
      }
    });

    it('still flags one stuck before its script started after ten minutes', () => {
      const engine = new VerdictEngine();
      engine.starting('t1');

      vi.advanceTimersByTime(IDLE_TIMEOUT_MS);

      expect(engine.getIdleSince('t1')).not.toBeNull();
    });
  });

  describe('idle while the task waits on the user (ADR-0018, W1)', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('still flags silence during a running structured turn', () => {
      const engine = new VerdictEngine();
      const session = new FakeRunnerSession();
      engine.watch(buildTask(), session);

      session.emitOutput('› Bash(npm test)\n');
      vi.advanceTimersByTime(IDLE_TIMEOUT_MS);

      expect(engine.getIdleSince('t1')).not.toBeNull();
    });

    it('does not flag a paused task, and resumes watching when its next turn starts', () => {
      const engine = new VerdictEngine();
      const session = new FakeRunnerSession();
      engine.watch(buildTask(), session);
      session.emitOutput('working\n');
      session.emitTurnEnd('completed');

      engine.pauseIdle('t1');
      vi.advanceTimersByTime(2 * IDLE_TIMEOUT_MS);
      expect(engine.getIdleSince('t1')).toBeNull();

      session.sendMessage('carry on');
      vi.advanceTimersByTime(IDLE_TIMEOUT_MS);
      expect(engine.getIdleSince('t1')).not.toBeNull();
    });

    it('clears an idle flag already raised when the task starts waiting', () => {
      const engine = new VerdictEngine();
      const idleEvents: (string | null)[] = [];
      engine.onIdleChange((_id, idleSince) => idleEvents.push(idleSince));
      const session = new FakeRunnerSession();
      engine.watch(buildTask(), session);
      session.emitOutput('working\n');
      vi.advanceTimersByTime(IDLE_TIMEOUT_MS);

      engine.pauseIdle('t1');

      expect(engine.getIdleSince('t1')).toBeNull();
      expect(idleEvents.at(-1)).toBeNull();
    });

    it('keeps a checkpoint quiet until it is answered', () => {
      const engine = new VerdictEngine();
      const session = new FakeRunnerSession();
      engine.watch(buildTask(), session);
      void session.callCheckpoint('ok?');

      engine.pauseIdle('t1');
      vi.advanceTimersByTime(2 * IDLE_TIMEOUT_MS);
      expect(engine.getIdleSince('t1')).toBeNull();

      engine.approveCheckpoint('t1');
      vi.advanceTimersByTime(IDLE_TIMEOUT_MS);
      expect(engine.getIdleSince('t1')).not.toBeNull();
    });
    it('does not flag a task waiting on a tool approval, and resumes once the last one is answered', () => {
      const engine = new VerdictEngine();
      const session = new FakeRunnerSession();
      engine.watch(buildTask(), session);
      session.emitOutput('working\n');

      session.requestPermission('p1', 'Bash', { command: 'npm test' });
      session.requestPermission('p2', 'Edit', { file_path: 'a.ts' });
      vi.advanceTimersByTime(2 * IDLE_TIMEOUT_MS);
      expect(engine.getIdleSince('t1')).toBeNull();

      session.answerPermission('p1', { decision: 'allow' });
      vi.advanceTimersByTime(2 * IDLE_TIMEOUT_MS);
      expect(engine.getIdleSince('t1')).toBeNull();

      session.withdrawPermission('p2');
      vi.advanceTimersByTime(IDLE_TIMEOUT_MS);
      expect(engine.getIdleSince('t1')).not.toBeNull();
    });

    it('clears an idle flag already raised when a tool approval is asked', () => {
      const engine = new VerdictEngine();
      const idleEvents: (string | null)[] = [];
      engine.onIdleChange((_id, idleSince) => idleEvents.push(idleSince));
      const session = new FakeRunnerSession();
      engine.watch(buildTask(), session);
      session.emitOutput('working\n');
      vi.advanceTimersByTime(IDLE_TIMEOUT_MS);

      session.requestPermission('p1', 'Bash', { command: 'npm test' });

      expect(engine.getIdleSince('t1')).toBeNull();
      expect(idleEvents.at(-1)).toBeNull();
    });

    it('keeps watching through a request the task mode already answered', () => {
      const engine = new VerdictEngine();
      const session = new FakeRunnerSession();
      engine.watch(buildTask(), session);
      session.emitOutput('working\n');

      session.emitEvent({ type: 'permission_request', id: 'p1', name: 'Read', detail: '{}', decided: { decision: 'allow' } });
      vi.advanceTimersByTime(IDLE_TIMEOUT_MS);

      expect(engine.getIdleSince('t1')).not.toBeNull();
    });

    it('does not flag a task waiting on a tool call it has in flight, and watches again once its result is in', () => {
      const engine = new VerdictEngine();
      const session = new FakeRunnerSession();
      engine.watch(buildTask(), session);
      session.emitOutput('working\n');

      session.emitEvent({ type: 'tool_call', id: 'c1', name: 'Bash', args: { command: 'npm test' } });
      vi.advanceTimersByTime(3 * IDLE_TIMEOUT_MS);
      expect(engine.getIdleSince('t1')).toBeNull();

      session.emitEvent({ type: 'tool_result', id: 'c1', name: 'Bash', output: 'ok', success: true });
      vi.advanceTimersByTime(IDLE_TIMEOUT_MS);
      expect(engine.getIdleSince('t1')).not.toBeNull();
    });

    it('stops waiting on a call whose turn ended without its result', () => {
      const engine = new VerdictEngine();
      const session = new FakeRunnerSession();
      engine.watch(buildTask(), session);

      session.emitEvent({ type: 'tool_call', id: 'c1', name: 'Bash', args: { command: 'npm test' } });
      session.emitTurnEnd('interrupted');
      vi.advanceTimersByTime(IDLE_TIMEOUT_MS);

      expect(engine.getIdleSince('t1')).not.toBeNull();
    });

    it('backs off: each flag in an attempt doubles the silence the next one needs, and a new attempt starts over', () => {
      const engine = new VerdictEngine();
      const flags: string[] = [];
      engine.onIdleChange((_id, idleSince) => { if (idleSince) flags.push(idleSince); });
      const session = new FakeRunnerSession();
      engine.watch(buildTask(), session);

      vi.advanceTimersByTime(IDLE_TIMEOUT_MS);
      expect(flags).toHaveLength(1);

      session.emitOutput('one line\n');
      vi.advanceTimersByTime(IDLE_TIMEOUT_MS);
      expect(flags).toHaveLength(1);
      vi.advanceTimersByTime(IDLE_TIMEOUT_MS);
      expect(flags).toHaveLength(2);

      session.emitOutput('another line\n');
      vi.advanceTimersByTime(4 * IDLE_TIMEOUT_MS - 1);
      expect(flags).toHaveLength(2);
      vi.advanceTimersByTime(1);
      expect(flags).toHaveLength(3);

      engine.watch(buildTask(), new FakeRunnerSession());
      vi.advanceTimersByTime(IDLE_TIMEOUT_MS);
      expect(flags).toHaveLength(4);
    });

    it('a flag nobody was told of puts off no later one, and one that was told still does (ADR-0057 R4)', () => {
      const engine = new VerdictEngine();
      const flags: number[] = [];
      const from = Date.now();
      let told = false;
      engine.onIdleChange((id, idleSince) => {
        if (idleSince) flags.push((Date.now() - from) / 60_000);
        else if (!told) engine.silenceUntold(id);
      });
      const session = new FakeRunnerSession();
      engine.watch(buildTask(), session);
      for (let i = 0; i < 3; i++) {
        vi.advanceTimersByTime(IDLE_TIMEOUT_MS);
        session.emitOutput('back\n');
      }
      vi.advanceTimersByTime(IDLE_TIMEOUT_MS);
      told = true;
      session.emitOutput('back\n');
      vi.advanceTimersByTime(2 * IDLE_TIMEOUT_MS);
      expect(flags).toEqual([10, 20, 30, 40, 60]);
    });

    const waits = (worksBelow?: () => boolean) => {
      const engine = new VerdictEngine();
      const flags: Array<[atMin: number, waiting?: boolean]> = [];
      const from = Date.now();
      engine.onIdleChange((_id, idleSince, _silentMs, waiting) => { if (idleSince) flags.push([(Date.now() - from) / 60_000, waiting]); });
      const session = Object.assign(new FakeRunnerSession(), worksBelow ? { worksBelow } : {});
      engine.watch(buildTask(), session);
      return { flags, session };
    };

    it('a silence that was a wait for the background puts no real one off (ADR-0057 R4)', () => {
      const { flags, session } = waits();
      for (let i = 0; i < 3; i++) {
        session.emitEvent({ type: 'background_wait', waiting: true });
        vi.advanceTimersByTime(30 * 60_000);
        session.emitEvent({ type: 'background_wait', waiting: false });
        session.emitOutput('back\n');
      }
      vi.advanceTimersByTime(IDLE_TIMEOUT_MS);
      expect(flags).toEqual([[10, true], [40, true], [70, true], [100, false]]);
    });

    it('nor does one while work went on below, whose end leaves the next a real one', () => {
      let below = true;
      const { flags, session } = waits(() => below);
      vi.advanceTimersByTime(20 * 60_000);
      session.emitOutput('.\n');
      below = false;
      vi.advanceTimersByTime(IDLE_TIMEOUT_MS);
      expect(flags).toEqual([[10, true], [30, false]]);
    });

    it('is no wait for the background once a message was delivered: its model has something to answer', () => {
      const { flags, session } = waits();
      session.emitEvent({ type: 'background_wait', waiting: true });
      session.emitEvent({ type: 'message_delivered', messageId: 'm1', text: 'And now?' });
      vi.advanceTimersByTime(IDLE_TIMEOUT_MS);
      expect(flags).toEqual([[10, false]]);
    });

    it('does not flag a task asking for approval before it printed anything', () => {
      const engine = new VerdictEngine();
      const session = new FakeRunnerSession();
      engine.watch(buildTask(), session);

      session.requestPermission('p1', 'Bash', { command: 'npm test' });
      vi.advanceTimersByTime(2 * IDLE_TIMEOUT_MS);
      expect(engine.getIdleSince('t1')).toBeNull();

      session.answerPermission('p1', { decision: 'allow' });
      vi.advanceTimersByTime(IDLE_TIMEOUT_MS);
      expect(engine.getIdleSince('t1')).not.toBeNull();
    });

    it('watches a new attempt afresh:the wait and the approval of the one before it are not its own', () => {
      const engine = new VerdictEngine();
      const before = new FakeRunnerSession('s1');
      engine.watch(buildTask(), before);
      before.requestPermission('p1', 'Bash', { command: 'npm test' });
      engine.pauseIdle('t1');

      engine.watch(buildTask(), new FakeRunnerSession('s2'));
      vi.advanceTimersByTime(IDLE_TIMEOUT_MS);

      expect(engine.getIdleSince('t1')).not.toBeNull();
    });

    it('stays quiet while a checkpoint still waits, though an approval was answered', () => {
      const engine = new VerdictEngine();
      const session = new FakeRunnerSession();
      engine.watch(buildTask(), session);
      session.requestPermission('p1', 'Bash', { command: 'npm test' });
      engine.pauseIdle('t1');

      session.answerPermission('p1', { decision: 'allow' });
      vi.advanceTimersByTime(2 * IDLE_TIMEOUT_MS);

      expect(engine.getIdleSince('t1')).toBeNull();
    });
  });

  describe('reset', () => {
    it('a stale exit after reset adds no verdict to the call\'s', async () => {
      const engine = new VerdictEngine();
      const verdicts: string[] = [];
      engine.onVerdict((_id, v) => verdicts.push(v.outcome));

      const sessionA = new FakeRunnerSession('sa', 'a');
      engine.watch(buildTask({ id: 'a' }), sessionA);
      sessionA.reportComplete({ status: 'done', summary: 'did it' });

      engine.reset();

      sessionA.emitExit(1);
      await flushMicrotasks();

      expect(verdicts).toEqual(['pass']);
    });
    // stop/loadPlan reset the engine before the old session is gone, so a
    // session from before the reset can still speak after the task's next watch.
    it('a session from before the reset cannot decide the next attempt of the same task', async () => {
      const engine = new VerdictEngine();
      const verdicts: string[] = [];
      engine.onVerdict((_id, v) => verdicts.push(v.outcome));
      const before = new FakeRunnerSession('s1');
      const after = new FakeRunnerSession('s2');

      engine.watch(buildTask(), before);
      engine.reset();
      engine.watch(buildTask(), after);
      before.reportComplete({ status: 'done', summary: 'old' });
      before.emitExit(1);
      await flushMicrotasks();

      expect(verdicts).toEqual([]);
      after.reportComplete({ status: 'done', summary: 'new' });
      expect(verdicts).toEqual(['pass']);
    });
  });
});
