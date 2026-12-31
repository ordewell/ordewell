import type { Attachment, ChildPlanEntry, CommandOutcome, ExecutionCommand, RunnerCommand, RunnerId, SurfacePlan, Task, TaskLogEvent, TreeOverview } from '@ordewell/core';
// The browser-safe entry: the desktop renderer runs this too.
import { CHILD_PLAN_ENDED, CHILD_PLAN_NOT_OPEN, checkpointCommand, checkpointNotWaiting, loopRemovalRefusal, newTaskFields, planEditChain, walkPlan } from '@ordewell/core/plan-utils';
import type { ChildCheckpointAnswer, HostToWebview, SettingsChange, TaskEdit, UnsentWords, WebviewToHost } from '../shared/protocol';
import type { ChatSessionHost } from './ChatSessionHost';
import type { ConversationViewHost } from './ConversationViewHost';
import { agreedToEnd, livePlanOf, livePlansUnder } from './childStops';
import { discardRunConfirmation, removeAttachmentsConfirmation, removeTaskConfirmation, runSettingRiskConfirmations } from './confirmations';
import { LostCall, messageOf } from './daemonTransport';
import type { PlannerChange } from './plannerChoice';
import type { TaskActionPort } from './TaskControls';
import { taskMessageCommand, type TaskComposerAction } from './taskMessages';

type Message<T extends WebviewToHost['type']> = Extract<WebviewToHost, { type: T }>;
export type CheckpointAnswerMessage = Message<'answerCheckpoint'>;
export type EscalationAnswerMessage = Message<'answerEscalation'>;

/** Messages given back unsent, for the composer: each one's words, and the files they were sent with. */
export interface TakenBack { texts: readonly string[]; attachments?: readonly Attachment[] }

/** What an edit that landed left the plan at, where the session is shared and says so. */
export interface LandedEdit { revision?: string }

/**
 * The session a webview's messages act on, in the Session's own terms. Two
 * adapters supply it: the extension host's over the Session in its process, and
 * {@link daemonWebviewSession} over a daemon's routes. An outcome is the
 * Session's, and is thrown over only when none came; where a method answers
 * something else, its refusal is thrown.
 */
export interface WebviewSession {
  /** Whose session this is. One adapter speaks for one session, wherever the window is by the time it is used. */
  readonly id: string;
  /**
   * Whether a runner waits at the task's checkpoint now. Undefined where only
   * the session's own host can say: it is sent the answer, and refuses it in
   * the same words.
   */
  awaitsCheckpoint(taskId: string): boolean | undefined;
  /** One command at the seam, as the user (ADR-0029). */
  execute(command: ExecutionCommand): Promise<CommandOutcome>;
  /** The user's answer to an escalation (ADR-0053). */
  answerEscalation(id: string, option: string, note?: string, confirmed?: boolean): Promise<CommandOutcome>;
  /** The user's yes or no to an outstanding request, a runner's or the planner's own. */
  decideApproval(id: string, granted: boolean): Promise<CommandOutcome>;
  /** Runs one of the runner's own commands (ADR-0018, R1). A refusal is thrown. */
  invokeTaskCommand(taskId: string, name: string, args: string): Promise<void>;
  /**
   * The plan's edits. A refusal is thrown as the session gave it, since it may
   * name an agent to sign in. `revision` is the plan the edit was made on, for
   * a session other clients edit too (ADR-0084 M8).
   */
  cardEdit(taskId: string, edit: TaskEdit, revision?: string): Promise<LandedEdit>;
  addTask(task: Partial<Task>, revision?: string): Promise<LandedEdit>;
  removeTask(taskId: string, revision?: string): Promise<LandedEdit>;
  /** The run's isolated work (ADR-0013). Each refusal is thrown. */
  reviewRunDiff(): Promise<string>;
  discardRun(): Promise<void>;
  cleanupRun(): Promise<void>;
  /** Adds the task that merges a conflicted task's branch by hand. */
  resolveConflict(taskId: string): Promise<void>;
  /** Deletes the session's files, and answers with the transcript that now names each. */
  removeAttachments(): Promise<SurfacePlan>;
  /** Stops the planner's turn, if any, and gives back what this window had queued behind it. */
  stopPlanner(): Promise<TakenBack>;
  /** The attempts whose log is saved, oldest first. */
  taskLogAttempts(taskId: string): Promise<readonly number[]>;
  taskLog(taskId: string, attempt: number): Promise<readonly TaskLogEvent[]>;
}

/**
 * The child plans a host shows beside its own (ADR-0055). A host with no
 * child view (the desktop app's chat today) has none, and their messages are
 * dropped.
 */
export interface ChildPlanPort {
  refresh(): Promise<void>;
  /** `taskId` is the task of it to land on. */
  open(childId: string, taskId?: string): Promise<void>;
  close(): void;
  /**
   * What a person says to the child on screen, and their answer on its own
   * task (ADR-0055 D20). A refusal is thrown as a surface says it: that the
   * child is not the one open, that one which has ended only reads, or why the
   * tree would not take it.
   */
  message(childId: string, text: string): Promise<'woken' | 'queued'>;
  answer(answer: ChildCheckpointAnswer): Promise<void>;
  /** Every plan below the root as the tree has them now: what a stop would take along. */
  plans(): Promise<readonly ChildPlanEntry[]>;
  /** One page of the plans below the root, or below the one at `under`. A refusal is thrown. */
  tree(query: { under?: string; from: number }): Promise<TreeOverview>;
  /** Stops one task of the child plan `childId`, which holds it, and answers in the seam's words. A refusal is thrown. */
  stop(childId: string, taskId: string): Promise<string>;
  /** Draws the child again as it is now, if it is still the one on screen. */
  show(childId: string): Promise<void>;
  openTaskLog(childId: string, taskId: string): Promise<void>;
}

/** What the chat's Run block shows (ADR-0030). */
export type RunBlock = Omit<Extract<HostToWebview, { type: 'setRunSettings' }>, 'type'>;

export interface WebviewHandlerPort {
  /**
   * The session on screen when it is read: a host may show another by the next
   * message, so what a message does goes to the one read as it came in, a
   * question the user takes their time over included.
   */
  readonly session: WebviewSession;
  post(message: HostToWebview): void;
  /** A card's answer was refused: a host that says so outside the chat too does it here. */
  refused?(message: string): void;
  /**
   * The plan may have moved under an act on it, refused or not: the cards are
   * drawn from what the session holds now, not from what was attempted.
   */
  planMoved(): void;
  /** The session's transcript was rewritten: the chat is drawn again from it, and the plan with it. */
  redraw(saved: SurfacePlan): void;
  /** The run's diff, where this host shows one; `read` is the session's, for a host that draws it from the text. */
  reviewDiff(read: () => Promise<string>): void | Promise<void>;
  /** Merge all in the host's own view of the changes, whose preflight asks there (ADR-0062 G8). False, or absent: it has none open, and the chat asks. */
  mergeInReview?(): Promise<boolean>;
  /**
   * Who plans (ADR-0009, ADR-0085). Resolves once the planner now held has been
   * sent, a refused switch's too; a refusal is thrown, or said here if it
   * should not wait for that.
   */
  setPlanner(provider: string): Promise<void>;
  /** The planner's model and effort, with the planner they were listed for. */
  setPlannerModel(change: PlannerChange): Promise<void>;
  /** Switches a runner in the open session (ADR-0086), and answers whether it is on now. A refusal is thrown. */
  setRunnerEnabled(runnerId: RunnerId, enabled: boolean): Promise<boolean>;
  /** Whether this computer still owes the note on subplanners for these runners, recording that it is shown if so (ADR-0055 D22). */
  claimSubplannerNote(runners: RunnerId[]): Promise<boolean>;
  /** Whether the session on screen has the runner on, as this host holds it. */
  runnerOn(runnerId: RunnerId): boolean;
  /** A switch was answered: the lists are drawn again from what is held. */
  runnersSettled(): void | Promise<void>;
  runBlock(sessionId: string): Promise<RunBlock>;
  /** Saves what is given, for the session and as the default, and answers with what is held then. */
  saveRunBlock(change: SettingsChange, sessionId: string): Promise<RunBlock>;
  showRunBlock(block: RunBlock): void;
  children?: ChildPlanPort;
  /** A message's handling failed: the host says so its own way, since a listener drops the promise. */
  failed(what: string, error: unknown): void;
  /** A card moves its task to `runner`: a host that reads each runner's models on demand reads its now, beside the edit. */
  runnerPicked?(runner: RunnerId): void;
}

/**
 * What a webview's message does to the session, and what the webview is told
 * of it, once for every host (ADR-0063 H7).
 */
export class WebviewHandler {
  private readonly edits = planEditChain();

  constructor(
    private readonly port: WebviewHandlerPort,
    /** What the task controls ask the same host for: the plan as drawn, its dialog and its place to say no. */
    private readonly surface: Pick<TaskActionPort, 'tasks' | 'ask' | 'refuse'>,
    private readonly conversation: Pick<ConversationViewHost, 'stop' | 'giveBack'>,
    private readonly chat: Pick<ChatSessionHost, 'mergeAll'>,
  ) {}

  /**
   * A rejection resumes the paused agent with the reason, rather than
   * cancelling the task. A delegated task's approval carries words and a raise
   * of its budget too (ADR-0056 M5, M8); the seam refuses them for any other.
   */
  async answerCheckpoint({ answerId, taskId, approved, reply, reason, raiseTokens, question }: CheckpointAnswerMessage): Promise<void> {
    const { port } = this;
    const outcome = port.session.awaitsCheckpoint(taskId) === false
      ? { ok: false as const, message: checkpointNotWaiting() }
      : await settled(() => port.session.execute(checkpointCommand(taskId, approved ? 'approve' : reply ? 'reply' : 'reject', approved ? { reason, raiseTokens, question } : { reason, question })));
    if (!outcome.ok) port.refused?.(outcome.message);
    // Said on success too: the card closed when the answer was given, and the
    // same question can be asked again, so the webview must know this one is
    // no longer in doubt. A refused answer leaves the question waiting.
    port.post({ type: 'checkpointResult', answerId, ...(outcome.ok ? {} : { error: outcome.message }) });
  }

  /**
   * The verdict goes to the inbox alone: the entry it names has usually left
   * the list by the time a refusal arrives. A Merge all that the user's
   * checkout held says what held it, so a surface that can clear that offers to.
   * A Merge all that carried no question of its own is asked as every other is.
   */
  async answerEscalation({ requestId, id, option, note, confirmed }: EscalationAnswerMessage): Promise<void> {
    const { port } = this;
    if (option === 'merge-all' && !confirmed) {
      await this.isolationAction({ type: 'isolationAction', action: 'merge' });
      // Merged, refused or left alone, it was said where it was asked: the card has nothing to add.
      port.post({ type: 'escalationAnswered', requestId, id, ok: true });
      return;
    }
    const outcome = await settled(() => port.session.answerEscalation(id, option, note, confirmed));
    if (outcome.ok) {
      port.post({ type: 'escalationAnswered', requestId, id, ok: true });
      return;
    }
    const stopped = outcome.payload?.kind === 'merge' && outcome.payload.result.outcome === 'blocked' ? outcome.payload.result.blocked : undefined;
    port.post({ type: 'escalationAnswered', requestId, id, ok: false, message: outcome.message, ...(stopped ? { heldBy: stopped } : {}) });
  }

  /** Nothing is told of an answer that landed: the session broadcasts `approval_settled`, which redraws the card with its outcome. */
  async resolveApproval({ id, granted }: Message<'resolveApproval'>): Promise<void> {
    const { session } = this.port;
    this.said(await settled(() => session.decideApproval(id, granted)));
  }

  /** Talking to a task from its card: a task not running, or a message already read, is the seam's refusal to word. */
  async taskMessage(message: TaskComposerAction & { taskId: string }): Promise<void> {
    const { session } = this.port;
    const outcome = await settled(() => session.execute(taskMessageCommand(message.taskId, message)));
    if (message.type !== 'sendTaskMessage' && message.type !== 'sendTaskMessageNow') this.said(outcome);
    else if (!outcome.ok) this.messageRefused(session, message.taskId, message.text, outcome.message);
  }

  async invokeTaskCommand({ taskId, name, args }: Message<'invokeTaskCommand'>): Promise<void> {
    const { session } = this.port;
    try {
      await session.invokeTaskCommand(taskId, name, args);
    } catch (error) {
      this.messageRefused(session, taskId, `/${name} ${args}`.trim(), messageOf(error));
    }
  }

  /** The commands a task's card offers, when the card asks and again when its runner loads them. */
  async taskCommands(taskId: string): Promise<void> {
    const { session } = this.port;
    const commands = await latestTaskCommands(session, taskId);
    if (this.shown(session)) this.port.post({ type: 'taskCommands', taskId, commands });
  }

  async editTask({ taskId, edit, revision }: Message<'editTask'>): Promise<void> {
    const { session } = this.port;
    if (edit.kind === 'runner') this.port.runnerPicked?.(edit.runner);
    const landed = await this.planEdit(revision, (base) => session.cardEdit(taskId, edit, base));
    if (!landed && edit.kind === 'prompt') this.wordsBack(session, { box: 'prompt', taskId, text: edit.prompt });
  }

  /** Only what the form fills in is read across: the id, the status and any assignment left blank are the session's to derive. */
  async addTask({ draft, revision }: Message<'addTask'>): Promise<void> {
    const { session } = this.port;
    const fields = newTaskFields(draft.title, draft.prompt);
    if (!fields) return;
    const { dependencies, assignedRunner, assignedModel, taskMode } = draft;
    const landed = await this.planEdit(revision, (base) => session.addTask({ ...fields, dependencies, assignedRunner, assignedModel, taskMode }, base));
    if (!landed) this.wordsBack(session, { box: 'newTask', draft });
  }

  /** The question names what depends on the task. A loop's check is refused without one: asking would promise a removal the session will not make (ADR-0045 L8). */
  async removeTask({ taskId, revision }: Message<'removeTask'>): Promise<void> {
    const { session } = this.port;
    const tasks = this.surface.tasks();
    const task = [...walkPlan(tasks)].find((placed) => placed.task.id === taskId)?.task;
    const refusal = task && loopRemovalRefusal(task);
    if (refusal) {
      this.surface.refuse(new Error(refusal));
      return;
    }
    if (await this.surface.ask(removeTaskConfirmation(tasks, taskId)) !== 'remove') return;
    await this.planEdit(revision, (base) => session.removeTask(taskId, base));
  }

  /** Whether it landed. A refusal is said here. */
  private async planEdit(revision: string | undefined, send: (base: string | undefined) => Promise<LandedEdit>): Promise<boolean> {
    try {
      await this.edits(revision, send);
      return true;
    } catch (error) {
      this.surface.refuse(error);
      return false;
    } finally {
      this.port.planMoved();
    }
  }

  /**
   * The handoff and conflict actions. Merge and discard cannot be undone, so
   * each is asked first. A failure is said in the chat, whose card asked.
   */
  async isolationAction({ action, taskId }: Message<'isolationAction'>): Promise<void> {
    const { port, surface } = this;
    const { session } = port;
    try {
      switch (action) {
        case 'reviewDiff':
          await port.reviewDiff(() => session.reviewRunDiff());
          return;
        case 'merge':
          if (!(await port.mergeInReview?.())) await this.chat.mergeAll();
          break;
        case 'discard':
          if (await surface.ask(discardRunConfirmation()) === 'discard') await session.discardRun();
          break;
        case 'cleanup':
          await session.cleanupRun();
          break;
        case 'resolveConflict':
          if (taskId) await session.resolveConflict(taskId);
          break;
      }
    } catch (error) {
      port.post({ type: 'showError', error: isolationFailed(error) });
    }
    // A read of the diff moves nothing; any of the others may have moved a task, refused or not.
    if (action !== 'reviewDiff') port.planMoved();
  }

  /** Remove attachments, once asked: the files go, and the transcript names what each message was sent with. False when the answer was no. */
  async removeAttachments(): Promise<boolean> {
    const { session } = this.port;
    if (await this.surface.ask(removeAttachmentsConfirmation()) !== 'remove') return false;
    const saved = await session.removeAttachments();
    if (this.shown(session)) this.port.redraw(saved);
    return true;
  }

  /**
   * Stop ends the planner's turn alone, never the plan or the dialogue. The
   * session stays busy until the turn has unwound, so what is typed meanwhile
   * is held, not raced against it.
   */
  async stopPlanning(): Promise<void> {
    const { session } = this.port;
    this.conversation.stop();
    const { texts, attachments } = await session.stopPlanner();
    if (texts.length > 0 && this.shown(session)) this.conversation.giveBack(texts.join('\n'), attachments);
  }

  /** Answered whatever happened: the chat keeps the model picker closed until this request is. */
  async setPlanner({ provider, requestId }: Message<'setPlanner'>): Promise<void> {
    try {
      await this.port.setPlanner(provider);
    } finally {
      this.port.post({ type: 'plannerChoiceSaved', requestId });
    }
  }

  /** An effort is a variant of its model, so a model picked with none is a pick of its default, never the last model's. */
  async setPlannerModel({ modelId, effort, provider }: Message<'setPlannerModel'>): Promise<void> {
    await this.port.setPlannerModel({ ...(provider ? { provider } : {}), model: modelId, effort: effort ?? '' });
  }

  /**
   * The pill shows the click until this request is answered, so the answer
   * goes out whatever happened, with the state the session on screen holds:
   * that puts back the pill of a refused switch, and paints nothing of a
   * session the window has left.
   */
  async setRunnerEnabled({ runnerId, enabled, requestId }: Message<'setRunnerEnabled'>): Promise<void> {
    const { port } = this;
    const { session } = port;
    let on: boolean | undefined;
    try {
      on = await port.setRunnerEnabled(runnerId, enabled);
    } catch (error) {
      if (this.shown(session)) port.failed('setRunnerEnabled', error);
    }
    const shown = this.shown(session);
    port.post({ type: 'runnerChoiceSaved', requestId, runnerId, enabled: shown && on !== undefined ? on : port.runnerOn(runnerId) });
    if (shown) await port.runnersSettled();
  }

  async claimSubplannerNote({ runners, requestId }: Message<'claimSubplannerNote'>): Promise<void> {
    const show = await this.port.claimSubplannerNote(runners).catch(() => false);
    this.port.post({ type: 'subplannerNoteClaimed', requestId, show });
  }

  /**
   * A change in the Run block: the risk questions first, then one write. The
   * values are shown again as held either way, so a no to any question, which
   * keeps the whole change, puts the old ones back.
   */
  async changeSettings({ change }: Message<'changeSettings'>): Promise<void> {
    const { port } = this;
    const { session } = port;
    const held = await port.runBlock(session.id);
    const { run: changed, ...rest } = change;
    const run = { ...changed };
    // The panel shows no delegation row where it is not offered (ADR-0056 M9), and never sets the kept
    // budget, which follows the one Subplanners are turned on at: a change with either did not come from it.
    const offered = held.delegationOffered === true;
    if (!offered) {
      delete run.delegationTokens;
      delete run.delegationUnlimited;
    }
    delete run.delegationBudget;
    for (const request of runSettingRiskConfirmations(run, held.run.delegationTokens, offered)) {
      if (await this.surface.ask(request) !== 'accept') {
        if (this.shown(session)) port.showRunBlock(held);
        return;
      }
    }
    const saved = await port.saveRunBlock({ ...rest, ...(Object.keys(run).length > 0 ? { run } : {}) }, session.id);
    if (this.shown(session)) port.showRunBlock(saved);
  }

  async messageChild({ childId, text }: Message<'messageChild'>): Promise<void> {
    const { children } = this.port;
    if (!children) return;
    let result: { status: 'woken' | 'queued' } | { error: string };
    try {
      if (!text.trim()) throw new Error(CHILD_PLAN_NOT_OPEN);
      result = { status: await children.message(childId, text) };
    } catch (error) {
      result = { error: messageOf(error) };
    }
    this.port.post({ type: 'childMessageResult', childId, ...result });
    await this.showChild(children, childId, 'status' in result);
  }

  /** Answered on the child's own task, so a depth-2 question never reaches the root. */
  async answerChildCheckpoint(answer: ChildCheckpointAnswer): Promise<void> {
    const { children } = this.port;
    if (!children) return;
    let error: string | undefined;
    try {
      await children.answer(answer);
    } catch (refused) {
      error = messageOf(refused);
    }
    this.port.post({ type: 'checkpointResult', answerId: answer.answerId, ...(error !== undefined ? { error } : {}) });
    await this.showChild(children, answer.childId, error === undefined);
  }

  async readTree({ requestId, under, from }: Message<'readTree'>): Promise<void> {
    const { children } = this.port;
    if (!children) return;
    try {
      this.port.post({ type: 'treePage', requestId, view: await children.tree({ ...(under === undefined ? {} : { under }), from }) });
    } catch (error) {
      this.port.post({ type: 'treePage', requestId, error: messageOf(error) });
    }
  }

  /** One task of a child plan: at once, as the root's own is, but asked first where it is a plan's delegated task. */
  async stopChildTask({ childId, taskId }: Message<'stopChildTask'>): Promise<void> {
    await this.stopBelow({ childId, taskId }, (plans) => ({ holder: childId, taskId, plan: livePlanOf(plans, childId, taskId) }));
  }

  /** A whole child plan, which is stopped as the task of the plan above that it carries out. */
  async stopChildPlan({ childId }: Message<'stopChildPlan'>): Promise<void> {
    await this.stopBelow({ childId }, (plans) => {
      const plan = plans.find((one) => one.sessionId === childId);
      if (!plan?.taskId || plan.state === 'ended') throw new Error(CHILD_PLAN_ENDED);
      return { holder: plan.depth <= 1 ? undefined : plan.parent, taskId: plan.taskId, plan };
    });
  }

  /** `at` is the child a person acts from, where what became of it is said. No `holder` is the root. */
  private async stopBelow(at: { childId: string; taskId?: string }, of: (plans: readonly ChildPlanEntry[]) => { holder: string | undefined; taskId: string; plan: ChildPlanEntry | undefined }): Promise<void> {
    const { children, session } = this.port;
    if (!children) return;
    let message: string;
    let landed = false;
    try {
      const plans = await children.plans();
      const { holder, taskId, plan } = of(plans);
      if (plan && !await agreedToEnd({ plans: () => children.plans(), ask: (request) => this.surface.ask(request) }, plan, plans, holder, taskId)) return;
      if (!this.shown(session)) return;
      message = holder === undefined ? await stoppedByCommand(session, taskId) : await children.stop(holder, taskId);
      const below = plan ? livePlansUnder(plan, plans) : 0;
      if (below > 0) message += below === 1 ? ' The plan below it stops too.' : ` The ${below} plans below it stop too.`;
      landed = true;
    } catch (error) {
      // Asked in a session the window has left: nothing there to tell.
      if (!this.shown(session)) return;
      message = `Not stopped: ${messageOf(error)}`;
    }
    this.port.post({ type: 'childNotice', ...at, message });
    await this.showChild(children, at.childId, landed);
  }

  /**
   * The child as it is after an act on it, landed or refused: a question that
   * has moved on is refused, and the one waiting now is what is shown next. The
   * result is told by now, so a view that cannot be read is no second word on
   * it, which would have the person send again what landed; after a refusal it
   * says nothing.
   */
  private async showChild(children: ChildPlanPort, childId: string, landed: boolean): Promise<void> {
    try {
      await children.show(childId);
    } catch (error) {
      if (landed) this.port.post({ type: 'childNotice', childId, message: messageOf(error) });
    }
  }

  private said(outcome: Settled): void {
    if (!outcome.ok) this.surface.refuse(new Error(outcome.message));
  }

  /** Said in the box it was typed in, never as the planner's error. */
  private messageRefused(session: WebviewSession, taskId: string, text: string, refused: string): void {
    this.port.refused?.(refused);
    this.wordsBack(session, { box: 'message', taskId, text, refused });
  }

  /** Task ids repeat across sessions, so words go back only while the one they were typed in is shown. */
  private wordsBack(session: WebviewSession, words: UnsentWords): void {
    if (this.shown(session)) this.port.post({ type: 'wordsBack', ...words });
  }

  private shown(session: WebviewSession): boolean {
    return session.id === this.port.session.id;
  }
}

/** How an act on the run's isolated work that failed is said, whichever view asked for it. */
export function isolationFailed(error: unknown): string {
  // A lost call says for itself what is known of it, which may be that it was done.
  return error instanceof LostCall ? error.message : `Isolation action failed: ${messageOf(error)}`;
}

/**
 * The commands a task's runner loaded, read off its latest attempt's log,
 * which holds a batch before the frame that cues this is sent. A log that
 * cannot be read offers none: the card still sends what is typed.
 */
export async function latestTaskCommands(session: Pick<WebviewSession, 'taskLogAttempts' | 'taskLog'>, taskId: string): Promise<readonly RunnerCommand[]> {
  try {
    const latest = (await session.taskLogAttempts(taskId)).at(-1);
    if (latest === undefined) return [];
    const events = await session.taskLog(taskId, latest);
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event?.type === 'runner_loaded') return event.commands;
    }
  } catch { /* as with a log that holds none */ }
  return [];
}

type Settled = { ok: true } | Pick<Extract<CommandOutcome, { ok: false }>, 'ok' | 'message' | 'payload'>;

async function stoppedByCommand(session: WebviewSession, taskId: string): Promise<string> {
  const outcome = await session.execute({ command: 'stop_task', task: taskId });
  if (!outcome.ok) throw new Error(outcome.message);
  return outcome.message;
}

/** A call that brought no outcome is a refusal to the webview too: its entry must not stay sending. */
async function settled(call: () => Promise<CommandOutcome>): Promise<Settled> {
  try {
    return await call();
  } catch (error) {
    return { ok: false, message: messageOf(error) };
  }
}
