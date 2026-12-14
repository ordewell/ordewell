import type { PlannerTurnFrame, PlannerTurnReplay, SessionMessage } from './SessionMessage';

type Frame<T extends PlannerTurnFrame['type']> = Extract<PlannerTurnFrame, { type: T }>;
type Delta = Frame<'planner_text_delta' | 'planner_thinking_delta'>;

/**
 * The most reasoning text a record keeps, in characters. Past it the oldest
 * reasoning goes first; the turn's tool rows and reply text are never dropped
 * (ADR-0017 R1).
 */
export const REPLAY_REASONING_CAP = 256 * 1024;

/**
 * What the open planner turn has broadcast that no transcript holds yet, for a
 * surface that joins the session while it runs (ADR-0017 R1). It hears every
 * broadcast of the session as it goes out, and is told of each landing of the
 * turn in the tick that writes it, so a read of it, of the transcript and of
 * the stream's position in one tick agree: every frame is in exactly one.
 *
 * Folded as it goes: a run of deltas of one segment is one frame, a building
 * plan display goes with the landing that settles it, retracted text goes at
 * once, and only the latest usage line is kept.
 */
export class OpenTurnRecord {
  private turn: { turnId: string; frames: PlannerTurnFrame[]; reasoning: number } | null = null;

  constructor(private readonly reasoningCap = REPLAY_REASONING_CAP) {}

  observe(msg: SessionMessage): void {
    if (msg.type === 'planner_turn_started') {
      this.turn = { turnId: msg.turnId, frames: [msg], reasoning: 0 };
      return;
    }
    const turn = this.turn;
    if (!turn || !('turnId' in msg) || msg.turnId !== turn.turnId) return;
    switch (msg.type) {
      case 'planner_turn_ended':
        this.turn = null;
        return;
      case 'planner_text_delta':
      case 'plan_token':
        this.fold(msg);
        return;
      case 'planner_thinking_delta':
        this.fold(msg);
        turn.reasoning += msg.text.length;
        this.capReasoning();
        return;
      case 'planner_text_retracted':
        // As a surface takes it back: the turn's text not yet settled, or that one segment's, with its plan display.
        turn.frames = turn.frames.filter((f) => !((f.type === 'planner_text_delta' || f.type === 'plan_token') && (msg.segmentId === undefined || f.segmentId === msg.segmentId)));
        return;
      case 'planner_usage':
        // One line, which each report replaces.
        turn.frames = [...turn.frames.filter((f) => f.type !== 'planner_usage'), msg];
        return;
      case 'planner_skill_loaded':
      case 'research_step':
      case 'research_step_done':
      case 'subagent_started':
      case 'subagent_finished':
      case 'planner_compaction':
        turn.frames.push(msg);
        return;
      default:
        return;
    }
  }

  /**
   * The turn wrote to the transcript, in the tick its read would see it. A
   * landing in mid-turn (a planner tool's commit) writes the turn's inputs and
   * settles its building plan display, but none of its research; the landing
   * of its reply (`settled`) writes everything, so only the start, which says
   * the turn still runs, stays until its end.
   */
  landed(turnId: string, settled: boolean): void {
    const turn = this.turn;
    if (turn?.turnId !== turnId) return;
    const [first, ...rest] = turn.frames;
    if (first.type !== 'planner_turn_started') return;
    // What the prompt line is drawn from goes: the transcript holds that line now.
    const start: Frame<'planner_turn_started'> = {
      type: 'planner_turn_started', turnId,
      ...(first.startedAt ? { startedAt: first.startedAt } : {}),
      ...(first.supervisor ? { supervisor: true } : {}),
      ...(first.queued ? { queued: true } : {}),
    };
    turn.frames = settled ? [start] : [start, ...rest.filter((f) => f.type !== 'plan_token')];
    if (settled) turn.reasoning = 0;
  }

  /** The open turn as a surface joining now is owed it; undefined when none is open. */
  current(): PlannerTurnReplay | undefined {
    return this.turn ? { turnId: this.turn.turnId, frames: [...this.turn.frames] } : undefined;
  }

  /** A delta onto the frame before it when that one is the same run's, as a surface would have appended it. */
  private fold(msg: Delta | Frame<'plan_token'>): void {
    const frames = this.turn!.frames;
    const last = frames.at(-1);
    if (last?.type === msg.type && last.segmentId === msg.segmentId && sameLane(last, msg)) {
      frames[frames.length - 1] = msg.type === 'plan_token'
        ? { ...msg, token: (last as Frame<'plan_token'>).token + msg.token }
        : { ...msg, text: (last as Delta).text + msg.text };
    } else {
      frames.push(msg);
    }
  }

  /** Oldest reasoning first, whole frames, until what is kept is under the cap. */
  private capReasoning(): void {
    const turn = this.turn!;
    if (turn.reasoning <= this.reasoningCap) return;
    const frames: PlannerTurnFrame[] = [];
    for (const frame of turn.frames) {
      if (frame.type === 'planner_thinking_delta' && turn.reasoning > this.reasoningCap) {
        turn.reasoning -= frame.text.length;
        continue;
      }
      frames.push(frame);
    }
    turn.frames = frames;
  }
}

function sameLane(a: PlannerTurnFrame, b: PlannerTurnFrame): boolean {
  return a.type !== 'planner_thinking_delta' || b.type !== 'planner_thinking_delta' || a.subagentId === b.subagentId;
}
