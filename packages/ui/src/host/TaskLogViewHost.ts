import type {
  AccountLimitSnapshot, Attachment, AwaitingReason, AttemptUsage, DisplayBlock, ExecutionCommand, RepairWait, SessionMessage, StreamStamp, TaskLogEvent, TaskLogPage, TaskLogTail,
} from '@ordewell/core';
// The browser-safe entry: the desktop renderer runs this too.
import {
  accountLimitsOf, assignedRunnerOf, EMPTY_TASK_LOG_FOLLOW, followTaskLog, glued, lastServedModel, taskActionCommand, taskLogHeaderView,
  type TaskLogFollow,
} from '@ordewell/core/plan-utils';
import { diffConversation } from '../shared/conversationPatch';
import type { KeptDraft } from '../chat/touch';
import type { ReadingBack } from '../shared/readingBack';
import type { HostToTaskLog, TaskLogRefund, TaskLogStatus, TaskLogToHost } from '../shared/taskLogProtocol';
import { taskMessageCommand } from './taskMessages';
import { arrived, placeOf, type SaidIn, type TaskSends, type TaskSent } from './taskSends';
import { timesSaid } from '../shared/timesSaid';

/** The plan fields a log's header and limits read, which a plan task and a run view's task both carry. */
export interface TaskLogTask {
  order: number;
  title: string;
  type: string;
  status: string;
  verdict?: { reason?: string } | null;
  assignedRunner?: string;
  assignedModel?: { modelId: string } | null;
  awaitingReason?: AwaitingReason;
  skipReason?: string;
  resumeAt?: string | null;
  attemptUsage?: readonly AttemptUsage[];
}

/**
 * The task a log describes, as its host holds it now. What the run view
 * carries ready-made (the desktop app's) an in-process session derives (VS
 * Code's), so each host answers in its own terms.
 */
export interface TaskLogSubject {
  /** Absent once the task has left the plan: the log still draws what it holds. */
  task?: TaskLogTask;
  /** The task's dotted reference ("2", "2.1"): a subtask's own order restarts at 1. */
  label?: string;
  /** When its runner went quiet, if it has. */
  idleSince: string | null;
  /** Its last attempt left a runner session the composer can continue (ADR-0018, K1). */
  continuable: boolean;
  /** Its runner's requests waiting on the user (ADR-0018, A1). */
  approvals: number;
  /** What its checkpoint asks, where its box can answer. */
  asks?: string;
  /** A conflict repair of it starts by itself once this clears (ADR-0015). */
  repairWaits?: RepairWait;
  /** It is only as it was last known, until the session is read again. */
  behind?: boolean;
}

/** Which attempts have a saved log, and the stream position the listing was read at. */
export interface TaskLogListing {
  attempts: number[];
  position?: StreamStamp;
}

/** One attempt's saved log, and the stream position it was read at, which live batches are joined by. */
export interface TaskLogRead {
  events: TaskLogEvent[];
  position?: StreamStamp;
  /** The log's end, from a host that was asked for it and has it; `events` is empty then. */
  tail?: TaskLogTail;
  /** What came before the block it was asked `before`. */
  page?: TaskLogPage;
}

/**
 * What differs between the hosts that draw a task log: where its file and
 * task are read, how a command reaches the seam, and how a file is opened.
 * A read may answer at once (an in-process session) or later (a daemon's
 * route); either way it carries the position its live batches are joined by.
 */
export interface TaskLogViewPort {
  subject(): TaskLogSubject;
  /** How the host lists a runner (`displayName`), where the view cannot learn it itself. */
  runnerListedName?(runnerId: string): string | undefined;
  /** Every runner's account limits; the log shows only those of the runner its task is assigned to. */
  accountLimits?(): readonly AccountLimitSnapshot[];
  attempts(): TaskLogListing | Promise<TaskLogListing>;
  /** `page` asks for the log's end alone, or the page before a block: only where {@link inPages}. */
  readAttempt(attempt: number, page?: { blocks: '1'; before?: string }): TaskLogRead | Promise<TaskLogRead>;
  /** The log is read from its end, a page at a time (ADR-0090): what is not looked at is not sent. */
  inPages?: boolean;
  /** One command at the seam as the user (ADR-0029). The seam's refusal is thrown, in its own words. */
  execute(command: ExecutionCommand): Promise<void>;
  /** A message with files the session keeps; absent where the surface attaches none to a task. */
  messageWithFiles?(text: string, attachments: readonly Attachment[]): Promise<unknown>;
  /** Asks, then deletes the session's files; false when the person said no. */
  removeAttachments?(): Promise<boolean>;
  /** Runs one of the runner's own commands (ADR-0018, R1). */
  invokeTaskCommand(name: string, args: string): unknown;
  /** Open a workspace-relative file the handoff saved, such as its patch (ADR-0050). */
  openFile(path: string): void;
  /** A child runner's log: which child it speaks to, and why it cannot now. Asked afresh with each status, as both move with the tree. */
  child?(): NonNullable<TaskLogStatus['child']>;
  /** Something the log showed as failed, for a host that also keeps a record of them. */
  failed?(error: string): void;
}

const NO_LIMITS = JSON.stringify([]);

// A child's seam takes a person's message and nothing that forces (ADR-0056 M8).
const CHILD_MESSAGES: ReadonlySet<TaskLogToHost['type']> = new Set(['ready', 'loadEarlier', 'selectAttempt', 'openFile', 'sendTaskMessage']);

// A plan event that can change what the header says; anything else, a planner's text deltas included, costs the log nothing.
const TASK_STATE_EVENTS: ReadonlySet<SessionMessage['type']> = new Set([
  'status_update', 'task_updated', 'task_started', 'execution_complete', 'execution_stopped',
]);

/** A reassignment of runner or model is a new binding: what the old one was seen running on no longer speaks for it. */
function assignmentKey(task: TaskLogTask): string {
  return `${task.assignedRunner}\0${task.assignedModel?.modelId ?? ''}`;
}

function isThenable<T>(value: T | Promise<T>): value is Promise<T> {
  return typeof (value as { then?: unknown } | null)?.then === 'function';
}

/**
 * One task's log (ADR-0018, V1), on the host side, for the VS Code tab and the
 * desktop app's Details alike: it reads the saved attempt, folds the live
 * `task_log` batches after it by stream position so a batch the read already
 * holds is never drawn twice, and answers the log view's messages. It never
 * writes the log and never touches the task: messaging, taking back a queued
 * message, interrupting and answering a request all go through the command
 * seam as the user (ADR-0029), as the chat's controls do.
 */
export class TaskLogViewHost {
  private follow: TaskLogFollow = followTaskLog(EMPTY_TASK_LOG_FOLLOW, { type: 'opened' });
  private sent: readonly DisplayBlock[] = [];
  private ready = false;
  private lastStatus = '';
  /** What the view holds; a new one starts with none. */
  private lastLimits = NO_LIMITS;
  /**
   * The task's latest attempt, the model its own calls last ran on there, and
   * the assignment that was current when it was seen: an account that meters
   * one provider is drawn by what serves the task, not only by what was planned.
   */
  private served: { attempt: number; model?: string; assignment?: string } = { attempt: 0 };
  private readonly listeners = new Set<(message: HostToTaskLog) => void>();
  private saved: unknown;
  private kept: KeptDraft | undefined;
  private sends: TaskSends | undefined;
  private looking = false;
  private paging: 'idle' | 'loading' | 'failed' = 'idle';
  /** The attempt older pages were read of. */
  private pagedBack: number | undefined;
  /** The last read again, when it failed. */
  private failedRead: (() => void) | undefined;

  constructor(private readonly taskId: string, private readonly port: TaskLogViewPort) {}

  subscribe(listener: (message: HostToTaskLog) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      // A view that comes back says ready again and is sent the whole log then.
      if (this.listeners.size === 0) this.ready = false;
    };
  }

  getState(): unknown { return this.saved; }
  setState(state: unknown): void { this.saved = state; }
  keepIn(draft: KeptDraft): void { this.kept = draft; }
  /** Where a message is kept until it is known to have arrived. */
  keepSent(sends: TaskSends): void { this.sends = sends; }

  /**
   * A session event, with the stamp its frame carried. Only this task's log
   * changes the blocks; a task-bearing event refreshes the header either way.
   */
  receive(msg: SessionMessage & Partial<StreamStamp>): void {
    if (msg.type === 'task_log') {
      if (msg.taskId !== this.taskId) return;
      if (this.observeServed(msg.attempt, msg.events)) this.pushAccountLimits();
      const previous = this.follow.attempt;
      const position = msg.stream !== undefined && msg.seq !== undefined ? { stream: msg.stream, seq: msg.seq } : undefined;
      this.follow = followTaskLog(this.follow, { type: 'live', attempt: msg.attempt, events: msg.events, ...(position ? { position } : {}) });
      // A new attempt's batch carries only its own events from here: the file holds what came before them.
      if (this.ready && this.follow.attempt > previous) this.load(this.follow.attempt);
      else this.push();
      return;
    }
    if (TASK_STATE_EVENTS.has(msg.type)) this.refresh();
  }

  /** The task moved outside a `task_log` batch (a snapshot adopted, a child's tree changed, a reassignment): the header and limits are read again. */
  refresh(): void {
    this.pushStatus();
    this.pushAccountLimits();
    void this.giveBackSent();
  }

  /** The session is followed again, its daemon back: a log whose read failed meanwhile is read now. */
  followedAgain(): void {
    const failed = this.failedRead;
    this.failedRead = undefined;
    failed?.();
    void this.giveBackSent();
    if (this.paging !== 'failed') return;
    this.paging = 'idle';
    this.pushStatus();
  }

  /** Its live batches were missed for a while: what it shows is read again, a later attempt included unless an earlier one was picked. */
  reread(): void {
    if (!this.ready) return;
    if (this.follow.followLatest) this.loadLatest();
    else this.load(this.follow.attempt);
  }

  /**
   * The limits of the account the task's runner uses now, when they differ
   * from what the view was last sent. Never the planner's or another
   * runner's, and never from the attempt on screen: they are the account's
   * live state.
   */
  pushAccountLimits(): void {
    if (!this.ready) return;
    const task = this.port.subject().task;
    const limits = accountLimitsOf(this.port.accountLimits?.() ?? [], task && assignedRunnerOf(task), task && this.servedModel(task));
    const key = JSON.stringify(limits);
    if (key === this.lastLimits) return;
    this.lastLimits = key;
    this.emit({ type: 'accountLimits', limits });
  }

  post(msg: TaskLogToHost): void {
    if (this.port.child && !CHILD_MESSAGES.has(msg.type)) return;
    switch (msg.type) {
      case 'ready':
        this.ready = true;
        // The first attempt may not have existed when the host was built.
        if (this.follow.attempt === 0) this.loadLatest();
        else this.postInit();
        // A reloaded view holds nothing, so it is sent them whatever was sent before.
        this.lastLimits = NO_LIMITS;
        this.pushAccountLimits();
        void this.giveBackSent();
        return;
      case 'loadEarlier':
        void this.readOlder();
        return;
      case 'selectAttempt':
        if (this.follow.attempts.includes(msg.attempt)) this.load(msg.attempt);
        return;
      case 'invokeTaskCommand':
        this.control(() => this.port.invokeTaskCommand(msg.name, msg.args), { draft: `/${msg.name} ${msg.args}`.trim() });
        return;
      case 'sendTaskMessage':
        if (msg.attachments?.length) {
          const { text, attachments } = msg;
          this.deliver(text, () => {
            if (!this.port.messageWithFiles) throw new Error('This window cannot send files to a task.');
            return this.port.messageWithFiles(text, attachments);
          }, { files: attachments });
        } else this.deliver(msg.text, () => this.port.execute(taskMessageCommand(this.taskId, msg)), msg.question !== undefined ? { question: msg.question } : {});
        return;
      case 'removeAttachments':
        this.control(async () => { if (await this.port.removeAttachments?.()) this.emit({ type: 'attachmentsRemoved' }); });
        return;
      case 'removeQueuedTaskMessage':
        this.control(() => this.port.execute(taskMessageCommand(this.taskId, msg)), { takeBack: msg.id, ...(msg.filled ? { filled: msg.filled } : {}) });
        return;
      case 'sendTaskMessageNow':
        this.deliver(msg.text, () => this.port.execute(taskMessageCommand(this.taskId, msg)));
        return;
      case 'sendQueuedTaskMessageNow':
      case 'interruptTask':
        this.control(() => this.port.execute(taskMessageCommand(this.taskId, msg)));
        return;
      case 'cancelResume':
        this.control(() => this.port.execute(taskActionCommand('cancel-resume', this.taskId)));
        return;
      case 'resumeNow':
        this.follow = { ...this.follow, followLatest: true };
        this.control(() => this.port.execute(taskActionCommand('resume-now', this.taskId)));
        return;
      case 'continueTask':
        // The continue is a new attempt: show it, even from an earlier one.
        this.follow = { ...this.follow, followLatest: true };
        this.deliver(msg.text, () => this.port.execute({ command: 'retry_task', task: this.taskId, from: 'session', message: msg.text }), { continues: true });
        return;
      // The card settles when the task log reports the answer.
      case 'answerApproval':
        this.control(() => this.port.execute({
          command: 'answer_approval',
          task: this.taskId,
          approval: msg.id,
          answer: msg.decision.decision,
          ...(msg.decision.decision === 'deny' && msg.decision.note ? { note: msg.decision.note } : {}),
        }));
        return;
      case 'openFile':
        this.port.openFile(msg.path);
        return;
    }
  }

  status(): TaskLogStatus {
    const { task, label, idleSince, continuable, approvals, repairWaits, asks } = this.port.subject();
    const runner = (task && assignedRunnerOf(task)) ?? '';
    const listed = runner ? this.port.runnerListedName?.(runner) : undefined;
    return {
      taskId: this.taskId,
      order: task?.order ?? 0,
      ...(label !== undefined ? { orderLabel: label } : {}),
      title: task?.title ?? '',
      runner,
      ...(listed ? { runnerListedName: listed } : {}),
      script: task?.type === 'script',
      ...(this.port.child ? { child: this.port.child() } : {}),
      ...(asks !== undefined ? { asks } : {}),
      header: taskLogHeaderView({
        status: task?.status ?? '',
        ...(task ? { type: task.type } : {}),
        ...(task?.awaitingReason ? { awaitingReason: task.awaitingReason } : {}),
        ...(task?.skipReason !== undefined ? { skipReason: task.skipReason } : {}),
        ...(task?.verdict ? { verdict: task.verdict } : {}),
        resumeAt: task?.resumeAt ?? null,
        idleSince,
        continuable,
        ...(repairWaits ? { repairWaits } : {}),
        attemptUsage: task?.attemptUsage ?? [],
      }, this.follow, approvals, this.follow.attempt),
      taskStatus: task?.status ?? '',
      idleSince,
      turnStartedAt: this.follow.view.turnStartedAt ?? null,
      lastTurnEnd: this.follow.view.lastTurnEnd ?? null,
      queued: this.follow.view.queued,
      attempts: this.follow.attempts,
      attempt: this.follow.attempt,
      ...(this.back ? { earlier: this.back } : {}),
    };
  }

  private emit(message: HostToTaskLog): void {
    for (const listener of [...this.listeners]) listener(message);
  }

  /** Whether the latest attempt's own calls now name another model than before. */
  private observeServed(attempt: number, events: readonly TaskLogEvent[]): boolean {
    return this.observeModel(attempt, attempt >= this.served.attempt ? lastServedModel(events) : undefined);
  }

  private observeModel(attempt: number, served: string | undefined): boolean {
    const before = this.served;
    if (attempt > this.served.attempt) this.served = { attempt };
    const model = attempt === this.served.attempt ? served : undefined;
    const task = model ? this.port.subject().task : undefined;
    if (model && task) this.served = { attempt, model, assignment: assignmentKey(task) };
    return this.served.model !== before.model || this.served.assignment !== before.assignment;
  }

  /** What serves the task now: its latest attempt's model, while the assignment it ran under stands; else the assignment's. */
  private servedModel(task: TaskLogTask): string | undefined {
    if (this.served.model && this.served.assignment === assignmentKey(task)) return this.served.model;
    return task.assignedModel?.modelId;
  }

  private loadLatest(): void {
    this.whenRead(() => this.port.attempts(), (listing) => {
      this.follow = { ...this.follow, attempts: listing.attempts };
      const latest = listing.attempts.at(-1) ?? 0;
      // Nothing saved yet is no pick: the first attempt is followed when it starts.
      if (latest === 0) this.settle(0, [], listing.position);
      else this.load(latest);
    });
  }

  private load(attempt: number): void {
    this.follow = followTaskLog(this.follow, { type: 'picked', attempt });
    this.whenRead(() => (this.port.inPages ? this.port.readAttempt(attempt, { blocks: '1' }) : this.port.readAttempt(attempt)), (read) => {
      // What served a saved attempt the log did not hear live comes from this read, never from a second one.
      if (read.tail) this.observeModel(attempt, read.tail.model);
      else this.observeServed(attempt, read.events);
      this.settle(attempt, read.events, read.position, read.tail);
    });
  }

  private get back(): ReadingBack | undefined {
    if (this.follow.earlier === undefined) return this.pagedBack === this.follow.attempt ? 'start' : undefined;
    return this.paging === 'idle' ? 'more' : this.paging;
  }

  /** The page before the first block shown; one at a time. */
  private async readOlder(): Promise<void> {
    const { attempt, earlier: before } = this.follow;
    if (before === undefined || this.paging === 'loading') return;
    this.paging = 'loading';
    this.pushStatus();
    let page: TaskLogPage | undefined;
    try {
      ({ page } = await this.port.readAttempt(attempt, { blocks: '1', before }));
    } catch {
      // Said where the page would be, which offers it again.
    }
    this.paging = page || this.follow.attempt !== attempt ? 'idle' : 'failed';
    const was = this.follow;
    if (page) this.follow = followTaskLog(was, { type: 'older', attempt, before, ...page });
    if (this.follow !== was) this.pagedBack = attempt;
    this.push();
    this.pushStatus();
  }

  /** A read answered at once settles at once, so nothing can land between them; a later one when it comes. A failed one is shown either way. */
  private whenRead<T>(read: () => T | Promise<T>, then: (value: T) => void): void {
    // The newest read is the one shown, so only its failure is made good.
    this.failedRead = undefined;
    try {
      const value = read();
      if (isThenable(value)) {
        value.then(then).catch((error: unknown) => {
          this.failedRead = () => this.whenRead(read, then);
          this.showError(error);
        });
      }
      else then(value);
    } catch (error) {
      this.showError(error);
    }
  }

  private settle(attempt: number, events: TaskLogEvent[], position: StreamStamp | undefined, tail?: TaskLogTail): void {
    const before = this.follow;
    this.follow = followTaskLog(this.follow, { type: 'loaded', attempt, events, ...(position ? { position } : {}), ...(tail ? { tail } : {}) });
    // A read another pick overtook changes nothing, and draws nothing.
    if (this.follow === before) return;
    if (this.paging === 'failed') this.paging = 'idle';
    this.sent = [];
    if (this.ready) this.postInit();
  }

  private postInit(): void {
    const status = this.status();
    this.sent = this.follow.view.blocks;
    this.lastStatus = JSON.stringify(status);
    this.emit({ type: 'init', status, blocks: this.follow.view.blocks });
  }

  private push(): void {
    if (!this.ready) return;
    const patch = diffConversation(this.sent, this.follow.view.blocks);
    this.sent = this.follow.view.blocks;
    if (patch) this.emit({ type: 'patch', order: patch.order, changed: patch.changed });
    this.pushStatus();
  }

  private pushStatus(): void {
    if (!this.ready) return;
    const status = this.status();
    const key = JSON.stringify(status);
    if (key === this.lastStatus) return;
    this.lastStatus = key;
    this.emit({ type: 'status', status });
  }

  /** A refusal is the seam's answer, shown in the log rather than swallowed by an unhandled rejection. */
  private control(run: () => unknown, refund: TaskLogRefund = {}, done?: () => void): void {
    try {
      Promise.resolve(run()).catch((error: unknown) => this.showError(error, refund)).finally(done);
    } catch (error) {
      this.showError(error, refund);
      done?.();
    }
  }

  /** The person's words to the task: a refusal gives them back, and so does the next page if this one ends before the answer. */
  private deliver(text: string, run: () => unknown, { files, continues, question }: { files?: Attachment[]; continues?: true; question?: string } = {}): void {
    const { view, attempt, attempts } = this.follow;
    const latest = attempts.at(-1) ?? 0;
    // Files alone leave no words in the log to know them by.
    const done = text.trim() === '' ? undefined : this.sends?.start({
      text, ...(files ? { files } : {}), attempt: latest,
      ...(attempt === latest ? { next: view.nextId, ahead: timesSaid(view.queued.flatMap((m) => (m.from ? [] : [m.text])), text) } : { next: 1, ahead: 0 }),
      ...(continues ? { continues } : {}),
      ...(question !== undefined ? { question } : {}),
    });
    this.control(run, { draft: text, ...(files ? { attachments: files } : {}) }, done);
  }

  /**
   * Puts back in the box what a page before this one sent and the task does
   * not have. Its log is asked anew, back to where it stood when they left.
   */
  private async giveBackSent(): Promise<void> {
    const { sends } = this;
    if (!sends || sends.before.length === 0 || this.looking || !this.ready || this.port.subject().behind) return;
    this.giveBackAnswers(sends);
    const asked = sends.before.filter((sent) => sent.question === undefined);
    if (asked.length === 0) return;
    // Taken, a continue has its attempt before that has a log: only a task that can still be continued did not get it.
    const { continuable, resumable } = this.status().header;
    const waits = (attempts: readonly number[]) => asked.filter((sent) => sent.continues && !continuable && !resumable && (attempts.at(-1) ?? 0) <= sent.attempt);
    if (waits(this.follow.attempts).length === asked.length) return;
    this.looking = true;
    try {
      const { attempts } = await this.port.attempts();
      const logs = await this.saidSince(attempts, asked);
      // The view went meanwhile: they are still kept for the next one.
      if (!this.ready || this.sends !== sends) return;
      const waiting = waits(attempts);
      const known = asked.filter((sent) => arrived(sent, logs) || !waiting.includes(sent));
      const lost = known.filter((sent) => !arrived(sent, logs));
      const files = lost.flatMap((sent) => sent.files ?? []);
      if (lost.length > 0) this.emit({ type: 'giveBack', draft: glued(lost.map(({ text }) => text)), ...(files.length > 0 ? { attachments: files } : {}) });
      if (known.length > 0) sends.settle(known);
    } catch {
      // Still kept: asked again with the next connection, or by the next page.
    } finally {
      this.looking = false;
    }
  }

  /** An answer is no message of the log's: while its question is still asked it did not arrive, and once it is not, it did or came too late. */
  private giveBackAnswers(sends: TaskSends): void {
    const answers = sends.before.filter((sent) => sent.question !== undefined);
    if (answers.length === 0) return;
    const { task, asks } = this.port.subject();
    // The plan it is of may come after its log.
    if (!task) return;
    const lost = answers.filter((sent) => sent.question === asks);
    if (lost.length > 0) this.emit({ type: 'giveBack', draft: glued(lost.map(({ text }) => text)) });
    sends.settle(answers);
  }

  /** What the log shows since the oldest of `sends`, no further back than it takes to find them all. */
  private async saidSince(attempts: readonly number[], sends: readonly TaskSent[]): Promise<SaidIn[]> {
    const logs: SaidIn[] = [];
    const first = Math.min(...sends.map((sent) => sent.attempt));
    for (const attempt of attempts.filter((one) => one >= first).reverse()) {
      const read = await this.port.readAttempt(attempt, { blocks: '1' });
      const { view, earlier } = followTaskLog(EMPTY_TASK_LOG_FOLLOW, { type: 'loaded', attempt, events: read.events, ...(read.tail ? { tail: read.tail } : {}) });
      const log = { attempt, blocks: view.blocks, queued: view.queued };
      logs.push(log);
      const from = Math.min(...sends.map((sent) => (sent.attempt < attempt ? 1 : sent.attempt === attempt ? sent.next : Infinity)));
      for (let before = earlier; before !== undefined && placeOf(before) > from && !sends.every((sent) => arrived(sent, logs));) {
        const { page } = await this.port.readAttempt(attempt, { blocks: '1', before });
        if (!page) throw new Error('The log cannot be read further back.');
        log.blocks = [...page.blocks, ...log.blocks];
        before = page.earlier;
      }
    }
    return logs;
  }

  private showError(err: unknown, { draft, attachments, takeBack, filled }: TaskLogRefund = {}): void {
    const error = err instanceof Error ? err.message : String(err);
    this.port.failed?.(error);
    // The view went while the words were out: they wait where its box is drawn from, unless newer ones do.
    if (draft && this.listeners.size === 0 && !this.kept?.read().trim()) this.kept?.write(draft);
    if (filled && this.listeners.size === 0 && this.kept?.read() === filled) this.kept.write('');
    this.emit({ type: 'showError', error, ...(draft ? { draft } : {}), ...(attachments ? { attachments } : {}), ...(takeBack ? { takeBack } : {}), ...(filled ? { filled } : {}) });
  }
}
