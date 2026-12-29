import type { RunnerId } from '@ordewell/core';
import type { OpenableFile, SentFile, WebviewToHost } from '../shared/protocol';
import { isBuiltinSlashCommand } from '../shared/slashCommands';
import { ChatSessionHost, type SessionPort } from './ChatSessionHost';
import type { ConversationViewHost } from './ConversationViewHost';
import { WebviewHandler, type WebviewHandlerPort } from './WebviewHandler';

/**
 * What a chat host answers itself: the extension host in-process, the desktop
 * renderer over the daemon. Everything the two do alike is the router's; each
 * of these is where they differ, in transport or in what the host can show.
 * What a message does to the session is {@link WebviewHandler}'s where it has
 * moved there, over the `session` the host supplies.
 */
export interface ChatHostPort extends WebviewHandlerPort {
  /** The chat mounted, or mounted again: it is owed the host's state. */
  ready(): void | Promise<void>;
  /** Detect coding agents and discover models again. */
  /** `rediscover`: the user asked, so what a host holds of each runner's models is asked again. */
  refreshModels(rediscover: boolean): void | Promise<void>;
  /** Asked every few seconds while no agent is ready, so it overlaps nothing and says nothing unless what can plan changed. */
  lookForAgents(): void | Promise<void>;
  /** A built-in slash command (`isBuiltinSlashCommand`), trimmed. Its alias is the host's to resolve. */
  slashCommand(text: string): Promise<void>;
  newSession(): void | Promise<void>;
  /** Answered with `lastGoal`, once it is read; the empty screen waits on nothing. */
  readLastGoal(): void;
  openSession(sessionId: string): Promise<void>;
  /** Sign a coding agent in with its own login; none named is the active planner. */
  loginPlanner(runner: string | undefined): Promise<void>;
  openTaskLog(taskId: string): void;
  openFile(path: string): void;
  /** The small version of a picture a message was sent with; none where there is none. A read that fails is none too. */
  lookAtAttachment(sha256: string): Promise<{ mime: string; data: string } | undefined>;
  /** An attached file in the host's own preview, which says what is wrong with one it cannot show. */
  openAttachment(file: OpenableFile): void;
  /** An https page; the host decides what it opens. */
  openLink(url: string): void;
  setPlanDockHeight(height: number): void;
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
  private readonly handler: WebviewHandler;

  constructor(
    private readonly conversation: ConversationViewHost,
    session: SessionPort,
    private readonly port: ChatHostPort,
  ) {
    this.chat = new ChatSessionHost(conversation, session);
    this.handler = new WebviewHandler(port, session, conversation, this.chat);
  }

  /** Never rejects: a host's listener drops the promise, so a failure is the port's to say. */
  async route(msg: WebviewToHost): Promise<void> {
    try {
      await this.dispatch(msg);
    } catch (error) {
      this.port.failed(msg.type, error);
    }
  }

  /** For a view beside the chat that says a failure itself: this one rejects. */
  removeAttachments(): Promise<boolean> {
    return this.handler.removeAttachments();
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

  /** A runner loaded its commands: the task's card is told, as when it asks. */
  taskCommands(taskId: string): Promise<void> {
    return this.handler.taskCommands(taskId);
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
      case 'lookForAgents':
        await port.lookForAgents();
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
        await this.removeAttachments();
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
        await this.handler.stopPlanning();
        return;
      case 'newSession':
        await port.newSession();
        await port.children?.refresh();
        return;
      case 'readLastGoal':
        port.readLastGoal();
        return;
      case 'openSession':
        await port.openSession(msg.sessionId);
        return;
      case 'loginPlanner':
        await port.loginPlanner(msg.runner);
        return;
      case 'setPlanner':
        await this.handler.setPlanner(msg);
        return;
      case 'setPlannerModel':
        await this.handler.setPlannerModel(msg);
        return;
      case 'claimSubplannerNote':
        await this.handler.claimSubplannerNote(msg);
        break;
      case 'setRunnerEnabled':
        await this.handler.setRunnerEnabled(msg);
        return;
      case 'changeSettings':
        await this.handler.changeSettings(msg);
        return;
      case 'resolveApproval':
        await this.handler.resolveApproval(msg);
        return;
      case 'answerCheckpoint':
        await this.handler.answerCheckpoint(msg);
        return;
      case 'answerEscalation':
        await this.handler.answerEscalation(msg);
        return;
      case 'editTask':
        await this.handler.editTask(msg);
        return;
      case 'removeTask':
        await this.handler.removeTask(msg);
        return;
      case 'addTask':
        await this.handler.addTask(msg);
        return;
      case 'sendTaskMessage':
      case 'sendTaskMessageNow':
      case 'removeQueuedTaskMessage':
      case 'sendQueuedTaskMessageNow':
      case 'interruptTask':
        await this.handler.taskMessage(msg);
        return;
      case 'getTaskCommands':
        await this.taskCommands(msg.taskId);
        return;
      case 'invokeTaskCommand':
        await this.handler.invokeTaskCommand(msg);
        return;
      case 'isolationAction':
        await this.handler.isolationAction(msg);
        return;
      // The log is its own view; the chat only asks for it to be opened.
      case 'openTaskLog':
        port.openTaskLog(msg.taskId);
        return;
      case 'openFile':
        port.openFile(msg.path);
        return;
      // Always answered: the chat asks for one picture after another.
      case 'lookAtAttachment': {
        const { sha256 } = msg;
        const picture = await port.lookAtAttachment(sha256).catch(() => undefined);
        port.post({ type: 'attachmentPicture', sha256, ...(picture ? { picture } : {}) });
        return;
      }
      case 'openAttachment':
        port.openAttachment(msg.file);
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
        await (msg.taskId === undefined ? port.children?.open(msg.childId) : port.children?.open(msg.childId, msg.taskId));
        return;
      case 'readTree':
        await this.handler.readTree(msg);
        return;
      case 'closeChild':
        port.children?.close();
        return;
      case 'messageChild':
        await this.handler.messageChild(msg);
        return;
      case 'answerChildCheckpoint':
        await this.handler.answerChildCheckpoint(msg);
        return;
      case 'stopChildTask':
        await this.handler.stopChildTask(msg);
        return;
      case 'stopChildPlan':
        await this.handler.stopChildPlan(msg);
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
