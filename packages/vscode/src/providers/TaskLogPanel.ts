import * as vscode from 'vscode';
import { builtinManifestOf, canContinue, isAccountRunnerId, type AccountLimitSnapshot, type CommandOutcome, type ExecutionActor, type ExecutionCommand, type IsolationView, type PendingApproval, type SessionMessage, type StreamStamp, type Task, type TaskLogEvent } from '@ordewell/core';
import { TaskLogViewHost } from '@ordewell/ui/host';
import type { TaskLogStatus, TaskLogToHost } from '@ordewell/ui/protocol';
import { renderWebviewHtml } from './webviewHtml';

/**
 * The Session calls a task-log panel makes (ADR-0018, M1, A1, K1). Narrowed to
 * the ones the panel owns, so its test needs no Session — the concrete
 * Session satisfies this structurally.
 */
export interface TaskLogSession {
  taskLogAttempts(taskId: string): number[];
  taskLog(taskId: string, attempt: number): TaskLogEvent[];
  /** Every control in the panel is a command at the seam, run as the user (ADR-0029). */
  execute(command: ExecutionCommand, actor: ExecutionActor): Promise<CommandOutcome>;
  invokeTaskCommand(taskId: string, name: string, args: string): string;
  outstandingApprovals(): PendingApproval[];
  /** Each task's isolation as the scheduler reads it: a repair waiting to start is said nowhere else. */
  isolationView(): IsolationView | null;
}

export interface TaskLogPanelDeps {
  session: TaskLogSession;
  /** A child runner's tab: which child it speaks to, and why it cannot now. Asked afresh with each status, as both move with the tree. */
  child?: () => NonNullable<TaskLogStatus['child']>;
  getTask: (taskId: string) => Task | undefined;
  /** The task's dotted reference ("2", "2.1"): a subtask's own order restarts at 1. */
  orderLabel?: (taskId: string) => string | undefined;
  /** Every runner's account limits; the panel shows only those of the runner its task is assigned to. */
  accountLimits?: () => readonly AccountLimitSnapshot[];
  /** Open a workspace-relative file the handoff saved, such as its patch (ADR-0050). */
  openFile: (path: string) => void;
  /** When the task's runner went quiet, if it has: seeds a panel that opens after the stream said so. */
  idleSince?: (taskId: string) => string | null;
  /** What the task's checkpoint asks, where the tab's box can answer it. */
  asks?: (taskId: string) => string | undefined;
  log: (msg: string) => void;
}

/**
 * One task's log tab (ADR-0018, V1): an editor webview over ui's
 * {@link TaskLogViewHost}, which the desktop app draws its Details through
 * too. What is VS Code's own is here: the webview, the tab title, and the
 * in-process session the port reads, where a read and a broadcast share one
 * stack, so a local sequence stamps both as the daemon's stream does.
 */
export class TaskLogPanel {
  private readonly host: TaskLogViewHost;
  private sequence = 0;
  /** When the runner last went quiet, as the status stream says it: a plan task keeps no such field to read. */
  private idleSince: string | null;

  constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly taskId: string,
    deps: TaskLogPanelDeps,
    extensionUri: vscode.Uri,
    onDisposed: () => void,
  ) {
    panel.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'dist', 'webviews')],
    };
    panel.webview.html = renderWebviewHtml({
      webview: panel.webview,
      extensionUri,
      script: 'tasklog.js',
      title: 'Task log',
    });
    this.idleSince = deps.idleSince?.(taskId) ?? null;
    const { session } = deps;
    const position = (): StreamStamp => ({ stream: 'in-process', seq: this.sequence });
    this.host = new TaskLogViewHost(taskId, {
      subject: () => {
        const task = deps.getTask(taskId);
        const isolation = session.isolationView()?.tasks[taskId];
        const label = deps.orderLabel?.(taskId);
        return {
          ...(task ? { task } : {}),
          ...(label !== undefined ? { label } : {}),
          idleSince: this.idleSince,
          ...(task?.awaitingReason === 'checkpoint' ? { asks: deps.asks?.(taskId) } : {}),
          continuable: task ? canContinue(task) : false,
          approvals: session.outstandingApprovals().filter((p) => p.request.kind === 'runner_tool' && p.request.taskId === taskId).length,
          ...(isolation?.state === 'conflict' && isolation.repairWaits ? { repairWaits: isolation.repairWaits } : {}),
        };
      },
      // The webview holds no runner list, so an account's name travels with the status (ADR-0082).
      runnerListedName: (id) => (isAccountRunnerId(id) ? builtinManifestOf(id)?.displayName : undefined),
      ...(deps.accountLimits ? { accountLimits: deps.accountLimits } : {}),
      attempts: () => ({ attempts: session.taskLogAttempts(taskId), position: position() }),
      readAttempt: (attempt) => ({ events: session.taskLog(taskId, attempt), position: position() }),
      execute: async (command) => {
        const outcome = await session.execute(command, { kind: 'user' });
        if (!outcome.ok) throw new Error(outcome.message);
      },
      invokeTaskCommand: (name, args) => session.invokeTaskCommand(taskId, name, args),
      openFile: deps.openFile,
      ...(deps.child ? { child: deps.child } : {}),
      failed: (error) => deps.log(`Task log control failed: ${error}`),
    });
    this.host.subscribe((message) => {
      if (message.type === 'init' || message.type === 'status') panel.title = taskTabTitle(message.status);
      void panel.webview.postMessage(message);
    });
    panel.webview.onDidReceiveMessage((msg: TaskLogToHost) => this.host.post(msg));
    panel.onDidDispose(() => onDisposed());
  }

  /** Bring the tab to the front; used when "Open chat" is clicked on an open panel. */
  reveal(): void { this.panel.reveal(); }

  dispose(): void { this.panel.dispose(); }

  /** A session event, which the host filters to its own task. */
  receive(msg: SessionMessage): void {
    if (msg.type === 'status_update') {
      // An update leaves out a task that has not moved.
      const task = msg.tasks.find((t) => t.id === this.taskId);
      if (task) this.idleSince = task.idleSince ?? null;
    }
    this.host.receive(msg.type === 'task_log' ? { ...msg, stream: 'in-process', seq: ++this.sequence } : msg);
  }

  /** The monitor read an account again. */
  pushAccountLimits(): void { this.host.pushAccountLimits(); }

  /** Something outside the session's stream moved what the header says: a child's tree does. */
  statusChanged(): void { this.host.refresh(); }
}

/** The tab title ADR-0018 asks for: `Task N · <title>`, with a subtask's dotted reference. */
export function taskTabTitle(status: Pick<TaskLogStatus, 'order' | 'orderLabel' | 'title'>): string {
  return `Task ${status.orderLabel ?? status.order} · ${status.title}`;
}
