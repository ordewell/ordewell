import type { RunnerId } from '@ordewell/core';
import type {
  ChildCheckpointAnswer, IsolationActionKind, SentFile, SettingsChange, TaskDraft, TaskEdit, WebviewToHost,
} from '../shared/protocol';
import { isBuiltinSlashCommand } from '../shared/slashCommands';
import { ChatSessionHost, type SessionPort } from './ChatSessionHost';
import type { ConversationViewHost } from './ConversationViewHost';

/** The messages a task's composer sends, from its card or its log: the task log host answers the same ones. */
export type TaskComposerMessage = Extract<WebviewToHost, {
  type: 'sendTaskMessage' | 'sendTaskMessageNow' | 'removeQueuedTaskMessage' | 'sendQueuedTaskMessageNow' | 'interruptTask';
}>;

export type CheckpointAnswerMessage = Extract<WebviewToHost, { type: 'answerCheckpoint' }>;
export type EscalationAnswerMessage = Extract<WebviewToHost, { type: 'answerEscalation' }>;

/**
 * The child plans a host shows beside its own (ADR-0055). A host with no
 * child view (the desktop app's chat today) has none, and their messages are
 * dropped.
 */
export interface ChildPlanPort {
  refresh(): Promise<void>;
  open(childId: string): Promise<void>;
  close(): void;
  message(childId: string, text: string): Promise<void>;
  answer(answer: ChildCheckpointAnswer): Promise<void>;
  openTaskLog(childId: string, taskId: string): Promise<void>;
}

/**
 * What a chat host answers itself: the extension host in-process, the desktop
 * renderer over the daemon. Everything the two do alike is the router's; each
 * of these is where they differ, in transport or in what the host can show.
 */
export interface ChatHostPort {
  /** The chat mounted, or mounted again: it is owed the host's state. */
  ready(): void | Promise<void>;
  /** Detect coding agents and discover models again. */
  /** `rediscover`: the user asked, so what a host holds of each runner's models is asked again. */
  refreshModels(rediscover: boolean): void | Promise<void>;
  /** A built-in slash command (`isBuiltinSlashCommand`), trimmed. Its alias is the host's to resolve. */
  slashCommand(text: string): Promise<void>;
  /** Stop the planner turn in flight, if any. */
  stopPlanning(): void | Promise<void>;
  /** Remove attachments: the session's files go, and the chat is redrawn from the transcript that names them. */
  removeAttachments(): Promise<void>;
  newSession(): void | Promise<void>;
  setPlanner(provider: string, requestId: string): Promise<void>;
  /** `provider`: the planner the model was listed for, to be applied with it; absent from an older chat. */
  setPlannerModel(modelId: string, effort: string | undefined, provider?: string): Promise<void>;
  setRunnerEnabled(runnerId: RunnerId, enabled: boolean, requestId: string): Promise<void>;
  changeSettings(change: SettingsChange): Promise<void>;
  /** Sign a coding agent in with its own login; none named is the active planner. */
  loginPlanner(runner: string | undefined): Promise<void>;
  resolveApproval(id: string, granted: boolean): Promise<void>;
  /** Answered back with `checkpointResult`, refused or not. */
  answerCheckpoint(answer: CheckpointAnswerMessage): Promise<void>;
  /** Answered back with `escalationAnswered`, refused or not. */
  answerEscalation(answer: EscalationAnswerMessage): Promise<void>;
  /** `revision`: the plan the edit was made on; a session with one client may ignore it. */
  editTask(taskId: string, edit: TaskEdit, revision?: string): Promise<void>;
  removeTask(taskId: string, revision?: string): Promise<void>;
  addTask(draft: TaskDraft, revision?: string): Promise<void>;
  taskMessage(message: TaskComposerMessage): void | Promise<void>;
  /** Answered back with `taskCommands`. */
  taskCommands(taskId: string): void | Promise<void>;
  invokeTaskCommand(taskId: string, name: string, args: string): void | Promise<void>;
  isolationAction(action: IsolationActionKind, taskId: string | undefined): Promise<void>;
  openTaskLog(taskId: string): void;
  openFile(path: string): void;
  /** An https page; the host decides what it opens. */
  openLink(url: string): void;
  setPlanDockHeight(height: number): void;
  children?: ChildPlanPort;
  /** A message's handling threw: the host says so its own way, since a listener drops the promise. */
  failed(what: string, error: unknown): void;
}

/**
 * Every message the chat sends, routed once for both chat hosts (VS Code's
 * extension host and the desktop renderer). The prompt side goes through
 * {@link ChatSessionHost} over the host's session; the rest is the host's,
 * through its {@link ChatHostPort}. Nothing here decides anything about the
 * plan.
 */
export class ChatRouter {
  /** The chat over the host's session, for what the host starts itself (a Merge all from its own view). */
  readonly chat: ChatSessionHost;

  constructor(
    private readonly conversation: ConversationViewHost,
    session: SessionPort,
    private readonly port: ChatHostPort,
  ) {
    this.chat = new ChatSessionHost(conversation, session);
  }

  /** Never rejects: a host's listener drops the promise, so a failure is the port's to say. */
  async route(msg: WebviewToHost): Promise<void> {
    try {
      await this.dispatch(msg);
    } catch (error) {
      this.port.failed(msg.type, error);
    }
  }

  /**
   * A planner turn the chat did not send has returned (VS Code's palette
   * compaction): what was held goes, unless a turn still holds the session.
   */
  async release(): Promise<void> {
    try {
      await this.chat.release();
    } catch (error) {
      this.port.failed('sendMessage', error);
    }
  }

  private async dispatch(msg: WebviewToHost): Promise<void> {
    const { port } = this;
    switch (msg.type) {
      case 'ready':
        await port.ready();
        return;
      // A per-task model dropdown opened: a runner cold at activation would
      // otherwise keep showing an empty catalog until the next reconnect.
      case 'refreshModels':
        await port.refreshModels(msg.rediscover === true);
        return;
      case 'sendMessage':
        if (msg.again) await this.chat.sendAgain(msg.text, msg.runners);
        else await this.send(msg.text, msg.typed ?? false, msg.runners, msg.attachments);
        return;
      // Typed while the chat saw a turn in flight: one that has ended since
      // leaves nothing to wait for, and it goes as typed, a slash command included.
      case 'holdPrompt':
        if (!(await this.chat.hold(msg.text, msg.attachments))) await this.send(msg.text, true, undefined, msg.attachments);
        return;
      case 'unsendPrompt':
        await this.chat.unsend(msg.toComposer);
        return;
      case 'unqueuePrompt':
        await this.chat.unqueue(msg.id, msg.toComposer);
        return;
      // A built-in is the host's to run either way; it never stops a turn.
      case 'sendMessageNow':
        if (isBuiltinSlashCommand(msg.text)) await this.send(msg.text, true, undefined);
        else await this.chat.sendNow(msg.text, msg.attachments);
        return;
      case 'removeAttachments':
        await port.removeAttachments();
        return;
      // A Retry compaction is a planner turn the chat did not send, so nothing
      // else releases what was typed while it ran.
      case 'sendSystemCommand':
        await this.chat.systemCommand(msg.command, msg.taskId ?? '', msg.requestId);
        await this.chat.release();
        return;
      case 'addNote':
        this.conversation.note('system', msg.text);
        return;
      case 'stopResearch':
        await port.stopPlanning();
        return;
      case 'newSession':
        await port.newSession();
        await port.children?.refresh();
        return;
      case 'loginPlanner':
        await port.loginPlanner(msg.runner);
        return;
      case 'setPlanner':
        await port.setPlanner(msg.provider, msg.requestId);
        return;
      case 'setPlannerModel':
        await port.setPlannerModel(msg.modelId, msg.effort, msg.provider);
        return;
      case 'setRunnerEnabled':
        await port.setRunnerEnabled(msg.runnerId, msg.enabled, msg.requestId);
        return;
      case 'changeSettings':
        await port.changeSettings(msg.change);
        return;
      // The same resolution every surface funnels through: the session
      // broadcasts `approval_settled`, which redraws the card with its outcome.
      case 'resolveApproval':
        await port.resolveApproval(msg.id, msg.granted);
        return;
      case 'answerCheckpoint':
        await port.answerCheckpoint(msg);
        return;
      case 'answerEscalation':
        await port.answerEscalation(msg);
        return;
      case 'editTask':
        await port.editTask(msg.taskId, msg.edit, ...(msg.revision === undefined ? [] : [msg.revision] as const));
        return;
      case 'removeTask':
        await port.removeTask(msg.taskId, ...(msg.revision === undefined ? [] : [msg.revision] as const));
        return;
      case 'addTask':
        await port.addTask(msg.draft, ...(msg.revision === undefined ? [] : [msg.revision] as const));
        return;
      case 'sendTaskMessage':
      case 'sendTaskMessageNow':
      case 'removeQueuedTaskMessage':
      case 'sendQueuedTaskMessageNow':
      case 'interruptTask':
        await port.taskMessage(msg);
        return;
      case 'getTaskCommands':
        await port.taskCommands(msg.taskId);
        return;
      case 'invokeTaskCommand':
        await port.invokeTaskCommand(msg.taskId, msg.name, msg.args);
        return;
      case 'isolationAction':
        await port.isolationAction(msg.action, msg.taskId);
        return;
      // The log is its own view; the chat only asks for it to be opened.
      case 'openTaskLog':
        port.openTaskLog(msg.taskId);
        return;
      case 'openFile':
        port.openFile(msg.path);
        return;
      case 'openLink':
        port.openLink(msg.url);
        return;
      case 'setPlanDockHeight':
        port.setPlanDockHeight(msg.height);
        return;
      case 'refreshChildren':
        await port.children?.refresh();
        return;
      case 'openChild':
        await port.children?.open(msg.childId);
        return;
      case 'closeChild':
        port.children?.close();
        return;
      case 'messageChild':
        await port.children?.message(msg.childId, msg.text);
        return;
      case 'answerChildCheckpoint':
        await port.children?.answer(msg);
        return;
      case 'openChildTaskLog':
        await port.children?.openTaskLog(msg.childId, msg.taskId);
        return;
      default: {
        const exhaustive: never = msg;
        return exhaustive;
      }
    }
  }

  /**
   * A built-in slash command is the host's to run, not a prompt: it is never
   * held, never drawn as the user's (a key typed after `/key-set` must not sit
   * in the chat), and what was held goes once it returns, since a command
   * such as `/compact` is a planner turn the chat did not send. Any other
   * `/word` is a skill the planner resolves, a button's included.
   */
  private async send(text: string, typed: boolean, runners: readonly RunnerId[] | undefined, files?: readonly SentFile[]): Promise<void> {
    if (!isBuiltinSlashCommand(text)) {
      await this.chat.send(text, typed, runners, files);
      return;
    }
    try {
      await this.port.slashCommand(text.trim());
    } catch (error) {
      this.port.failed(`slash command "${text.trim()}"`, error);
    }
    await this.chat.release();
  }
}
