import type {
  AccountLimitsFrame, ChildPlanView, ChildTreeFrame, RunSnapshotFrame, SessionMessage, SessionNotice, StreamStamp,
} from '@ordewell/core';
import {
  beforeOpenTurn, DaemonRefusal, DaemonStream, ReconnectBackoff,
  type DaemonFrame, type DaemonRouteId, type RouteBody, type RouteResponse,
} from '@ordewell/core/plan-utils';
import type { ChildCheckpointAnswer, HostToWebview } from '../shared/protocol';
import { ConversationViewHost } from './ConversationViewHost';
import type { ChildPlanPort } from './ChatRouter';
import { joinedTurn, replayTurn } from './DaemonStream';
import type { StreamEvent } from './daemonTransport';

const NOT_OPEN = 'The child plan is no longer open.';
const ENDED = 'This child plan has ended, so it only reads.';
const NO_LOG = 'The log of a subplanner\'s task opens in the terminal for now: ordewell tasks, or the TUI.';
const NO_SOCKET = 'This window cannot follow a child plan live: what shows is as it was when opened.';

/** The daemon's close codes for a child socket: this root does not hold the plan, or has itself closed. */
const GONE = new Set([4404, 1001]);

/** What moves a child's card: the frames after which its view is read again. */
const VIEW_CHANGES: ReadonlySet<string> = new Set([
  'status_update', 'plan_generated', 'task_started', 'task_updated', 'execution_complete', 'execution_stopped',
]);

type ChildRead = ChildPlanView & { position: StreamStamp };

/** What the host of a chat gives the child plans: the daemon's calls, its child socket where it has one, and the chat to draw into. */
export interface DaemonChildPorts {
  call<Id extends DaemonRouteId>(route: Id, params?: Readonly<Record<string, string>>, body?: RouteBody<Id>): Promise<RouteResponse<Id>>;
  /** A child plan's own socket, `/ws/session/:root/child/:childId`: each frame as it comes, then `closed` once. Returns the unsubscribe. */
  subscribeChild?(rootId: string, childId: string, listener: (event: StreamEvent) => void): () => void;
  /** The session at the top, which every child is found through. */
  rootId(): string;
  post(message: HostToWebview): void;
}

/** The child as the pane draws it: the read, less the place in the socket it was taken at. */
function withoutPosition(read: ChildRead): ChildPlanView {
  const view: Partial<ChildRead> = { ...read };
  delete view.position;
  return view as ChildPlanView;
}

function errorText(error: unknown): string { return error instanceof Error ? error.message : String(error); }

/** What a surface says for a refusal: an ended child's own words offer a Continue a fresh retry may have taken away. */
function refusalText(error: unknown): string {
  return error instanceof DaemonRefusal && error.code === 'child_view_only' ? ENDED : errorText(error);
}

/** One child's socket, held while what it follows is read over REST (ADR-0017), as the root's is. */
class ChildStream extends DaemonStream<ChildRead> {
  constructor(private readonly selection: Selection, read: () => Promise<ChildRead>, failed: (error: unknown) => void) {
    super(read, failed);
  }

  /** Reads now and holds every frame meanwhile: the socket was opened first, so nothing between is missed. */
  open(): Promise<void> { return this.reload(); }

  protected tree(_frame: ChildTreeFrame): void { /* the root's socket carries the tree */ }
  protected limits(_frame: AccountLimitsFrame): void { /* a child's socket carries none */ }
  protected snapshot(frame: RunSnapshotFrame): void { this.selection.adoptRun(frame.view); }
  protected broadcast(frame: SessionMessage | SessionNotice): void { this.selection.hear(frame); }
  protected loaded(read: ChildRead): StreamStamp { return this.selection.adopt(read); }
}

/** The child plan the pane has open, and everything that follows it. */
class Selection {
  readonly conversation: ConversationViewHost;
  private view: ChildPlanView | undefined;
  get shown(): boolean { return this.view !== undefined; }
  private reading = false;
  private again = false;
  stream: ChildStream | undefined;
  unsubscribe: (() => void) | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
  readonly backoff = new ReconnectBackoff();
  closed = false;

  constructor(readonly id: string, private readonly host: DaemonChildHost, private readonly ports: DaemonChildPorts) {
    // The pane keeps its own conversation; the rest of what a conversation host
    // posts (the composer's turn gate, held prompts) is the root's, which a
    // child must not move.
    this.conversation = new ConversationViewHost((message) => {
      if (message.type === 'conversationPatch') ports.post({ type: 'childConversation', childId: id, message });
    });
  }

  read(): Promise<ChildRead> {
    return this.ports.call('children.get', { id: this.ports.rootId(), childId: this.id }) as Promise<ChildRead>;
  }

  /** The read of the child, which replaces what the pane shows and redraws its conversation. */
  adopt(read: ChildRead): StreamStamp {
    const view = withoutPosition(read);
    this.view = view;
    this.ports.post({ type: 'childView', view });
    const turn = joinedTurn(view);
    if (view.plan) this.conversation.reload(beforeOpenTurn(view.plan, turn));
    else this.conversation.resync();
    // A turn already running holds the child's prose; without its start the
    // deltas after it would have no turn to land in (ADR-0017 R1).
    replayTurn(this.conversation, view.plannerTurnId, turn);
    return read.position;
  }

  adoptRun(run: ChildPlanView['run']): void {
    if (!this.view || this.closed) return;
    this.view = { ...this.view, run };
    this.ports.post({ type: 'childView', view: this.view });
  }

  hear(frame: SessionMessage | SessionNotice): void {
    if (this.closed) return;
    if (frame.type === 'notice') {
      this.ports.post({ type: 'childNotice', childId: this.id, message: frame.message });
      return;
    }
    this.conversation.receive(frame);
    if (VIEW_CHANGES.has(frame.type)) void this.show().catch((error: unknown) => this.host.report(this.id, error));
  }

  /** The child's card again, read now: after a frame that moved it, or an answer, or a seat leaving. Reads that overlap are one more read. */
  async show(): Promise<void> {
    if (this.reading) { this.again = true; return; }
    this.reading = true;
    try {
      do {
        this.again = false;
        const read = await this.read();
        if (this.closed) return;
        const view = withoutPosition(read);
        this.view = view;
        this.ports.post({ type: 'childView', view });
      } while (this.again);
    } finally {
      this.reading = false;
    }
  }

  stop(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.stream?.close();
    this.unsubscribe?.();
    this.stream = undefined;
    this.unsubscribe = undefined;
  }
}

/**
 * The chat's child plans over the daemon (ADR-0055 D20), for a host with no
 * in-process tree: the same pane the extension host draws, from the child's
 * own socket and the routes under `/api/sessions/:id/children`. The host of a
 * chat that offers delegation sets this as its {@link ChildPlanPort}.
 */
export class DaemonChildHost implements ChildPlanPort {
  private selected: Selection | undefined;
  private generation = 0;
  private refreshes = 0;
  /** The root the pane last read for: a chat moved to another session holds nothing of the old tree. */
  private root: string | undefined;

  constructor(private readonly ports: DaemonChildPorts) {}

  async refresh(): Promise<void> {
    const sequence = ++this.refreshes;
    const root = this.ports.rootId();
    if (this.root !== undefined && root !== this.root) {
      this.close();
      this.ports.post({ type: 'childClosed' });
    }
    this.root = root;
    const { children } = await this.ports.call('children.list', { id: root });
    if (sequence === this.refreshes && root === this.ports.rootId()) this.ports.post({ type: 'children', children, rootId: root });
  }

  async open(childId: string): Promise<void> {
    const generation = ++this.generation;
    this.closeSelection();
    this.ports.post({ type: 'childOpening', childId });
    const selection = new Selection(childId, this, this.ports);
    this.selected = selection;
    if (!this.ports.subscribeChild) this.ports.post({ type: 'childNotice', childId, message: NO_SOCKET });
    this.connect(selection, generation);
    // Socket first, then the read: a frame between them is held and ordered by what the read accounts for.
    try {
      await selection.stream?.open();
      if (!this.ports.subscribeChild) selection.adopt(await selection.read());
    } catch (error) {
      if (generation === this.generation) this.fail(selection, error);
    }
  }

  /** Follows the child's socket; a drop is followed again, and a plan the daemon no longer holds closes the pane. */
  private connect(selection: Selection, generation: number): void {
    const subscribe = this.ports.subscribeChild;
    if (!subscribe) return;
    const stream = new ChildStream(selection, () => selection.read(), (error) => {
      if (generation !== this.generation) return;
      // A plan never read has nothing to show: it closes, saying why. One shown stays, and says what failed.
      if (selection.shown) this.report(selection.id, error);
      else this.fail(selection, error);
    });
    selection.stream = stream;
    selection.unsubscribe = subscribe(this.ports.rootId(), selection.id, (event) => {
      if (generation !== this.generation || selection.stream !== stream) return;
      if (event.kind === 'frame') {
        selection.backoff.reset();
        stream.receive(event.frame as DaemonFrame);
        return;
      }
      selection.stream = undefined;
      stream.close();
      selection.unsubscribe?.();
      selection.unsubscribe = undefined;
      if (GONE.has(event.code)) {
        this.close();
        this.ports.post({ type: 'childClosed' });
        this.ports.post({ type: 'childNotice', childId: selection.id, message: NOT_OPEN });
        return;
      }
      selection.timer = setTimeout(() => {
        if (generation !== this.generation || selection.closed) return;
        this.connect(selection, generation);
        void selection.stream?.open().catch((error: unknown) => this.report(selection.id, error));
      }, selection.backoff.next());
    });
  }

  async message(childId: string, text: string): Promise<void> {
    const report = (result: { status?: 'woken' | 'queued'; error?: string }) => this.ports.post({ type: 'childMessageResult', childId, ...result });
    const selection = this.selected;
    if (!text.trim() || selection?.id !== childId) { report({ error: NOT_OPEN }); return; }
    try {
      const { status } = await this.ports.call('children.message', { id: this.ports.rootId(), childId }, { message: text });
      report({ status });
    } catch (error) {
      report({ error: refusalText(error) });
      return;
    }
    this.showAfter(selection);
  }

  /** The person's answer on this child's own task (ADR-0055 D20), so a depth-2 question never reaches the root. */
  async answer(answer: ChildCheckpointAnswer): Promise<void> {
    const { answerId, childId, taskId, question, answer: decision, reason } = answer;
    const report = (error?: string) => this.ports.post({ type: 'checkpointResult', answerId, ...(error !== undefined ? { error } : {}) });
    const selection = this.selected;
    if (selection?.id !== childId) { report(NOT_OPEN); return; }
    try {
      await this.ports.call(
        decision === 'approve' ? 'children.checkpointApprove' : 'children.checkpointReject',
        { id: this.ports.rootId(), childId, taskId },
        { question, ...(reason ? { reason } : {}) },
      );
      report();
    } catch (error) {
      report(refusalText(error));
      return;
    }
    // Not waiting any more: what is shown next is the question that is.
    this.showAfter(selection);
  }

  async openTaskLog(childId: string, _taskId: string): Promise<void> {
    this.ports.post({ type: 'childNotice', childId, message: NO_LOG });
  }

  close(): void { ++this.generation; this.closeSelection(); }

  /** The session above is left: what was open closes, and the pane is told. */
  leave(): void {
    const open = this.selected !== undefined;
    this.close();
    if (open) this.ports.post({ type: 'childClosed' });
  }

  dispose(): void { this.close(); ++this.refreshes; }

  /** The result is told by now, and a view that cannot be read is no second word on it: a person told "refused" of what landed would send it again. */
  private showAfter(selection: Selection): void {
    if (this.selected !== selection) return;
    void selection.show().catch((error: unknown) => this.report(selection.id, error));
  }

  private fail(selection: Selection, error: unknown): void {
    if (this.selected !== selection) return;
    this.close();
    this.ports.post({ type: 'childClosed' });
    this.report(selection.id, error);
  }

  private closeSelection(): void {
    this.selected?.stop();
    this.selected = undefined;
  }

  report(childId: string, error: unknown): void {
    this.ports.post({ type: 'childNotice', childId, message: errorText(error) });
  }
}
