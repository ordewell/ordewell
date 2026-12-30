import type { AccountLimitSnapshot, ChildPlanEntry, ChildPlanView, SessionMessage, StreamStamp } from '@ordewell/core';
import { walkPlan, type DaemonFrame } from '@ordewell/core/plan-utils';
import { applyConversationPatch, EMPTY_PATCHED_VIEW, type PatchedView } from '../shared/conversationPatch';
import type { ChildCheckpointAnswer } from '../shared/protocol';
import { childTaskSilence } from './childTask';
import { questionForBox } from './taskMessages';
import { asSaid, DaemonChildHost, type DaemonChildPorts } from './DaemonChildHost';
import { TaskLogViewHost } from './TaskLogViewHost';

export interface FollowedChildPorts extends Pick<DaemonChildPorts, 'call' | 'subscribeChild' | 'rootId'> {
  accountLimits(): readonly AccountLimitSnapshot[];
  openFile(path: string): void;
  /** Its tasks' logs are read from their end (`TaskLogViewPort.inPages`). */
  inPages?: boolean;
}

/** The child plan as last read; `gone` is why it cannot be followed now, with what was read of it before still there. */
export interface FollowedChildState {
  view?: ChildPlanView;
  gone?: string;
  /** Set while the view is only as it was last known: its socket closed, and it is not read since. */
  behind?: true;
}

/** The planner's conversation of the child, apart from its view: it moves with each piece of a reply, and a task's tab draws none of it. */
class FollowedConversation {
  private view: PatchedView = EMPTY_PATCHED_VIEW;
  private readonly listeners = new Set<() => void>();
  /** What comes next is a conversation read from the start: what is on screen stays until then. */
  anew = true;

  readonly getSnapshot = (): PatchedView => this.view;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  patch(patch: Parameters<typeof applyConversationPatch>[1]): void {
    this.show(applyConversationPatch(this.anew ? EMPTY_PATCHED_VIEW : this.view, patch));
    this.anew = false;
  }

  clear(): void {
    this.anew = true;
    this.show(EMPTY_PATCHED_VIEW);
  }

  private show(view: PatchedView): void {
    this.view = view;
    for (const listener of [...this.listeners]) listener();
  }
}

/**
 * One child plan followed for the screens open on it (ADR-0055 D20): a task's
 * tab, beside whatever the chat's pane shows, or on a phone the plan itself. A
 * tab outlives the pane, so it holds a socket of its own, from its first
 * subscriber to its last. Its runners take a person's words alone, on the
 * child's own routes (ADR-0056 M8).
 */
export class FollowedChild {
  private state: FollowedChildState = {};
  private readonly listeners = new Set<() => void>();
  private readonly logs = new Map<string, TaskLogViewHost>();
  private readonly host: DaemonChildHost;
  readonly conversation = new FollowedConversation();
  private following = false;
  private leaving: ReturnType<typeof setTimeout> | undefined;

  constructor(readonly childId: string, private readonly ports: FollowedChildPorts) {
    this.host = new DaemonChildHost({
      call: ports.call,
      ...(ports.subscribeChild ? {
        subscribeChild: (rootId, id, listener) => ports.subscribeChild!(rootId, id, (event) => {
          if (event.kind === 'closed') this.outdate();
          listener(event);
        }),
      } : {}),
      rootId: ports.rootId,
      post: (message) => {
        if (message.type === 'childView') this.update({ view: message.view });
        else if (message.type === 'childOpening') this.conversation.anew = true;
        else if (message.type === 'childConversation') this.conversation.patch(message.message);
        // What was read stays, and what a person was writing with it: the reason follows the close.
        else if (message.type === 'childNotice' && !this.host.holding) this.update({ ...this.state, gone: message.message });
      },
      frame: (frame) => this.receive(frame),
    });
  }

  readonly getSnapshot = (): FollowedChildState => this.state;

  readonly subscribe = (listener: () => void): (() => void) => {
    clearTimeout(this.leaving);
    this.listeners.add(listener);
    if (!this.following) {
      this.following = true;
      void this.host.open(this.childId);
    }
    return () => {
      this.listeners.delete(listener);
      // A tab drawn again in the same tick lets go and takes hold at once.
      if (this.listeners.size === 0) this.leaving = setTimeout(() => this.close(), 0);
    };
  };

  /** A person's words to its subplanner. A refusal is thrown as a surface says it. */
  message(text: string): Promise<'woken' | 'queued'> { return this.host.message(this.childId, text); }

  /** A person's answer to a question of one of its tasks. */
  answer(answer: ChildCheckpointAnswer): Promise<void> { return this.host.answer(answer); }

  /** The log of one of its tasks, with its place in it, for as long as a tab is open on the plan. */
  log(taskId: string): TaskLogViewHost {
    let log = this.logs.get(taskId);
    if (!log) {
      const params = (): Record<string, string> => ({ id: this.ports.rootId(), childId: this.childId, taskId });
      log = new TaskLogViewHost(taskId, {
        subject: () => {
          const placed = this.placed(taskId);
          return { ...(placed ? { task: placed.task, label: placed.label } : {}), idleSince: placed?.task.idleSince ?? null, continuable: false, approvals: 0, asks: questionForBox(placed?.task) };
        },
        accountLimits: () => this.ports.accountLimits(),
        attempts: () => this.ports.call('children.taskLog', params()),
        readAttempt: (attempt, page) => this.ports.call('children.taskLogAttempt', { ...params(), attempt: String(attempt), ...page }),
        ...(this.ports.inPages ? { inPages: true } : {}),
        execute: async (command) => {
          if (command.command === 'answer_checkpoint' && command.reply && command.question !== undefined) {
            return this.answer({ answerId: '', childId: this.childId, taskId, question: command.question, answer: 'reply', ...(command.reason ? { reason: command.reason } : {}) });
          }
          if (command.command !== 'message_task' || command.force) throw new Error('A child runner takes only a message.');
          try {
            await this.ports.call('children.taskMessage', params(), { message: command.text });
          } catch (error) {
            throw asSaid(error);
          }
        },
        invokeTaskCommand: () => undefined,
        openFile: (path) => this.ports.openFile(path),
        child: () => {
          const { view } = this.state;
          const note = view && childTaskSilence(view.child, this.placed(taskId)?.task, questionForBox(this.placed(taskId)?.task));
          return { id: this.childId, ...(note ? { note } : {}) };
        },
      });
      this.logs.set(taskId, log);
    }
    return log;
  }

  /**
   * The tree moved, which a child can do without a frame of its own: its
   * subplanner ends, or stops listening. One the daemon had let go, as it does
   * when it closes the session above, is opened again once the tree holds it.
   */
  refresh(tree: readonly Pick<ChildPlanEntry, 'sessionId'>[]): void {
    if (!this.following) return;
    if (this.host.holding) this.host.showSoon(this.childId);
    else if (tree.some(({ sessionId }) => sessionId === this.childId)) void this.host.open(this.childId);
  }

  /** The session above lets go of its own socket, to join it again: this one goes too, until the tree is told, with what is on screen kept. */
  pause(): void {
    this.host.close();
    this.outdate();
  }

  private outdate(): void {
    if (this.state.view && !this.state.behind) this.update({ ...this.state, behind: true });
  }

  close(): void {
    clearTimeout(this.leaving);
    this.following = false;
    this.host.close();
    this.logs.clear();
    this.state = {};
    this.conversation.clear();
  }

  private placed(taskId: string) {
    const { view } = this.state;
    return view && [...walkPlan(view.run.tasks)].find(({ task }) => task.id === taskId);
  }

  private receive(frame: DaemonFrame): void {
    if (frame.type === 'connected') {
      for (const log of this.logs.values()) log.reread();
      return;
    }
    if (frame.type === 'run_snapshot' || frame.type === 'child_tree' || frame.type === 'account_limits' || frame.type === 'notice') return;
    const message: SessionMessage & Partial<StreamStamp> = frame;
    for (const log of this.logs.values()) log.receive(message);
  }

  private update(state: FollowedChildState): void {
    this.state = state;
    for (const log of this.logs.values()) log.refresh();
    for (const listener of [...this.listeners]) listener();
  }
}
