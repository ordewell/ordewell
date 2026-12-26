import type {
  AccountLimitsFrame, ApprovalRequestMessage, ChildTreeFrame, DaemonFrame, PlannerTurnFrame, PlannerTurnReplay, RunSnapshotFrame, RunView, SessionMessage, SessionNotice, StreamStamp,
} from '@ordewell/core';
import { beforeOpenTurn, DaemonStream } from '@ordewell/core/plan-utils';
import type { HostToWebview } from '../shared/protocol';
import type { SavedConversation } from './ConversationViewHost';
import type { SessionCue, SessionView } from './SessionView';

/** A root session as a load over REST returns it, for the view to redraw from. */
export interface DaemonSessionState {
  /** The transcript the conversation is redrawn from: `SessionResponse.plan` or `AdoptSessionResponse.plan`. */
  conversation: SavedConversation;
  /** The run as the load read it; a later run snapshot replaces it. */
  run?: RunView;
  /** The planner turn running now, as `AdoptSessionResponse.plannerTurnId`: its prose lands in it. */
  plannerTurnId?: string;
  /**
   * What the conversation has shown since that turn started, as
   * `AdoptSessionResponse.plannerTurn`: absent from a daemon older than it,
   * where the turn is opened from its id alone.
   */
  plannerTurn?: PlannerTurnReplay;
  /** What of the socket the load accounts for, as `SessionResponse.position`; absent from a daemon older than it. */
  position?: StreamStamp;
  /** The planner's requests waiting at `position`, from a read that says: else they are the greeting's. */
  approvals?: readonly ApprovalRequestMessage[];
  /** Nothing was told since what the view shows: it stays as it is. */
  unchanged?: boolean;
}

export interface DaemonSessionHooks {
  /** Read the session as it stands, after the socket opened: `GET /api/sessions/:id`. */
  load(): Promise<DaemonSessionState>;
  /** What only the host can do, as {@link SessionView.receive} asks it. */
  cue(cue: SessionCue): void;
  /** A daemon's own word on the session; a chat has no place of its own for it. */
  notice?(notice: SessionNotice): void;
  failed(error: unknown): void;
}

/**
 * A root session's socket (`/ws/session/:id`) turned into the view the
 * in-process host draws: the same {@link SessionView}, fed frame by frame.
 */
export class DaemonSessionStream extends DaemonStream<DaemonSessionState> {
  /** The newest run snapshot not yet adopted: a load that covers it drops it. */
  private greeting: RunSnapshotFrame | null = null;
  /** The approvals asked and settled on the socket since that greeting: a load that covers them read them too. */
  private sinceGreeting: ApprovalFrame[] = [];

  constructor(
    private readonly view: SessionView,
    private readonly post: (msg: HostToWebview) => void,
    private readonly hooks: DaemonSessionHooks,
  ) {
    super(() => hooks.load(), (error) => hooks.failed(error));
  }

  protected tree(frame: ChildTreeFrame): void {
    this.post({ type: 'children', children: frame.children, rootId: frame.sessionId });
  }

  protected limits(frame: AccountLimitsFrame): void {
    this.post({ type: 'accountLimits', limits: frame.limits });
  }

  override receive(frame: DaemonFrame): void {
    // The greeting's waiting approvals, which a load that covers it drops with it.
    if (frame.type === 'run_snapshot') {
      this.greeting = frame;
      this.sinceGreeting = [];
    } else if (this.greeting && (frame.type === 'approval_request' || frame.type === 'approval_settled')) {
      this.sinceGreeting.push(frame);
    }
    super.receive(frame);
  }

  protected snapshot(frame: RunSnapshotFrame): void {
    if (this.greeting === frame) {
      this.greeting = null;
      this.sinceGreeting = [];
    }
    this.view.adopt({ run: frame.view, ...(frame.approvals ? { approvals: frame.approvals } : {}) });
  }

  protected broadcast(frame: SessionMessage | SessionNotice): void {
    if (frame.type === 'notice') { this.hooks.notice?.(frame); return; }
    const cue = this.view.receive(frame);
    if (cue) this.hooks.cue(cue);
  }

  protected loaded(state: DaemonSessionState): StreamStamp | undefined {
    if (state.unchanged) return state.position;
    const turn = joinedTurn(state);
    this.view.reload(beforeOpenTurn(state.conversation, turn));
    if (state.run) this.view.adopt({ run: state.run });
    replayTurn(this.view.conversation, state.plannerTurnId, turn);
    // A transcript keeps no approval card, and the snapshot that says which
    // still wait is dropped when the load covers it: put them back after the
    // turn's own cards, so none is drawn twice (as the TUI does). What waits
    // is what the load read: the greeting's list, moved on by the approvals
    // asked and settled after it that the load covers, whose frames it drops.
    const greeting = this.greeting;
    const since = this.sinceGreeting;
    this.greeting = null;
    this.sinceGreeting = [];
    if (state.approvals) this.view.conversation.waiting(state.approvals);
    else if (greeting?.approvals) this.view.conversation.waiting(waitingAt(greeting, since, state.position));
    return state.position;
  }
}

type ApprovalFrame = Extract<DaemonFrame, { type: 'approval_request' | 'approval_settled' }>;

/**
 * The approvals waiting at `position`: the greeting's, with each request and
 * settlement numbered after it and at or below `position` applied. One past
 * `position` is delivered after the load, and draws or settles its own card.
 */
function waitingAt(greeting: RunSnapshotFrame, since: readonly ApprovalFrame[], position: StreamStamp | undefined): ApprovalRequestMessage[] {
  const waiting = new Map((greeting.approvals ?? []).map((request) => [request.id, request] as const));
  if (!position || greeting.stream !== position.stream || greeting.seq === undefined) return [...waiting.values()];
  const after = greeting.seq;
  for (const frame of since) {
    if (frame.stream !== position.stream || frame.seq === undefined || frame.seq <= after || frame.seq > position.seq) continue;
    if (frame.type === 'approval_request') waiting.set(frame.id, frame);
    else waiting.delete(frame.id);
  }
  return [...waiting.values()];
}

/** The replay a load carries of the turn it says is running, when it is that turn's. */
export function joinedTurn({ plannerTurnId, plannerTurn }: Pick<DaemonSessionState, 'plannerTurnId' | 'plannerTurn'>): PlannerTurnReplay | undefined {
  return plannerTurn && (plannerTurnId === undefined || plannerTurn.turnId === plannerTurnId) ? plannerTurn : undefined;
}

/**
 * Open the turn a load says is running, and draw what the conversation has
 * shown since it started (ADR-0017 R1), its start first, onto the transcript
 * drawn as `beforeOpenTurn` cut it: read in the tick the load's position was,
 * so the frames past that position follow on from it. Without a record (an
 * older daemon) the turn is opened bare, and its earlier rows wait for it to
 * land. Into the conversation alone: the run is the load's own.
 */
export function replayTurn(conversation: { receive(frame: PlannerTurnFrame): unknown }, plannerTurnId: string | undefined, turn: PlannerTurnReplay | undefined): void {
  if (turn) {
    for (const frame of turn.frames) conversation.receive(frame);
    return;
  }
  if (plannerTurnId) conversation.receive({ type: 'planner_turn_started', turnId: plannerTurnId });
}
