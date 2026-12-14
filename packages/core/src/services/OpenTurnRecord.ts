import type { PlannerTurnFrame, PlannerTurnReplay, SessionMessage } from './SessionMessage';

type Frame<T extends PlannerTurnFrame['type']> = Extract<PlannerTurnFrame, { type: T }>;
type Delta = Frame<'planner_text_delta' | 'planner_thinking_delta'>;

/**
 * The most reasoning text a record keeps, in characters. Past it the oldest
 * reasoning goes first; the turn's tool rows and reply text are never dropped
 * (ADR-0017 R1).
 */
export const REPLAY_REASONING_CAP = 256 * 1024;

/** What leads a reasoning block the cap cut the start of, so a surface shows it was cut. */
export const REASONING_CUT = '…';

/**
 * What the conversation has shown since the open planner turn started, for a
 * surface that joins the session while it runs (ADR-0017 R1). It hears every
 * broadcast of the session as it goes out, and is told of the landing of the
 * turn's reply in the tick that writes it, so a read of it, of the transcript
 * and of the stream's position in one tick agree: every frame is in exactly
 * one.
 *
 * Until the reply lands, the surface draws the transcript only as it stood
 * when the turn started (`transcriptFrom`): whatever the transcript gained
 * meanwhile, a mid-turn change's line, a compaction's checkpoint, a command's
 * record, the turn's own inputs, is drawn by the frames kept here where it went
 * out, as a surface attached all along drew it. A plan broadcast keeps only
 * the entries past that point no earlier one carried ({@link TranscriptWritten}).
 *
 * Folded as it goes: a run of deltas of one segment is one frame, retracted
 * text goes at once, and only the latest usage line is kept.
 */
export class OpenTurnRecord {
  private turn: {
    turnId: string;
    frames: PlannerTurnFrame[];
    reasoning: number;
    /** Absent once the reply has landed, when the transcript holds everything but the start. */
    transcriptFrom?: number;
    /** Every transcript entry a kept frame carries, as JSON, so each is carried once. */
    written: Set<string>;
  } | null = null;

  /** `transcriptLength`: how many entries the session's transcript holds now, read as a turn starts. */
  constructor(
    private readonly reasoningCap = REPLAY_REASONING_CAP,
    private readonly transcriptLength: () => number = () => 0,
  ) {}

  observe(msg: SessionMessage): void {
    if (msg.type === 'planner_turn_started') {
      this.turn = { turnId: msg.turnId, frames: [msg], reasoning: 0, transcriptFrom: this.transcriptLength(), written: new Set() };
      return;
    }
    const turn = this.turn;
    if (!turn) return;
    if (msg.type === 'planner_turn_ended') {
      if (msg.turnId === turn.turnId) this.turn = null;
      return;
    }
    // The transcript a read returns holds all the turn showed: nothing more is owed.
    if (turn.transcriptFrom === undefined) return;
    switch (msg.type) {
      // Drawn whoever's they are, and written to the transcript past where the read draws it.
      case 'planner_message':
      case 'execution_action':
      case 'machine_action':
      case 'approval_request':
      case 'approval_settled':
      case 'approval_decided':
        turn.frames.push(msg);
        return;
      case 'plan_generated':
        this.wrote(msg.plan.conversationHistory?.slice(turn.transcriptFrom) ?? [], msg.turnId);
        return;
      default:
        break;
    }
    if (!('turnId' in msg) || msg.turnId !== turn.turnId) return;
    switch (msg.type) {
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
   * The turn wrote to the transcript, in the tick its read would see it. Only
   * the landing of its reply (`settled`) matters: that writes all it did, so
   * only the start, which says the turn still runs, stays until its end. A
   * landing in mid-turn (a planner tool's change) wrote past `transcriptFrom`,
   * which the read leaves to the frames kept here.
   */
  landed(turnId: string, settled: boolean): void {
    const turn = this.turn;
    if (!settled || turn?.turnId !== turnId) return;
    const [first] = turn.frames;
    if (first.type !== 'planner_turn_started') return;
    // What the prompt line is drawn from goes: the transcript holds that line now.
    const start: Frame<'planner_turn_started'> = {
      type: 'planner_turn_started', turnId,
      ...(first.startedAt ? { startedAt: first.startedAt } : {}),
      ...(first.supervisor ? { supervisor: true } : {}),
      ...(first.queued ? { queued: true } : {}),
    };
    this.turn = { turnId, frames: [start], reasoning: 0, written: new Set() };
  }

  /** The open turn as a surface joining now is owed it; undefined when none is open. */
  current(): PlannerTurnReplay | undefined {
    const turn = this.turn;
    if (!turn) return undefined;
    return { turnId: turn.turnId, frames: [...turn.frames], ...(turn.transcriptFrom !== undefined ? { transcriptFrom: turn.transcriptFrom } : {}) };
  }

  /**
   * A plan broadcast's transcript past `transcriptFrom`, which a surface folds
   * as it folded that broadcast, less every entry an earlier one carried: each
   * broadcast holds the whole transcript, so keeping it whole would grow the
   * record with the square of the turn's writes. Folding an entry again draws
   * nothing more (a surface draws only entries newer than it has seen, and
   * takes a held input only once), so leaving it out draws the same. Entries
   * are told apart by content, not index: a held input is spliced in mid-slice,
   * and an entry rewritten in place is carried again.
   */
  private wrote(entries: TranscriptWrittenEntries, turnId: string | undefined): void {
    const { frames, written } = this.turn!;
    const keyed = entries.map((entry) => [JSON.stringify(entry), entry] as const);
    const fresh = keyed.filter(([key]) => !written.has(key));
    if (fresh.length === 0) return;
    for (const [key] of fresh) written.add(key);
    frames.push({ type: 'transcript_written', entries: fresh.map(([, entry]) => entry), ...(turnId ? { turnId } : {}) });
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

  /**
   * Oldest reasoning first, whole frames, until what is kept is under the cap.
   * The newest, which deltas still fold onto, is never dropped whole: alone
   * past the cap, it keeps its latest text, led by {@link REASONING_CUT}.
   */
  private capReasoning(): void {
    const turn = this.turn!;
    if (turn.reasoning <= this.reasoningCap) return;
    const newest = lastIndex(turn.frames, (f) => f.type === 'planner_thinking_delta');
    const frames: PlannerTurnFrame[] = [];
    for (const [i, frame] of turn.frames.entries()) {
      if (frame.type === 'planner_thinking_delta' && i !== newest && turn.reasoning > this.reasoningCap) {
        turn.reasoning -= frame.text.length;
        continue;
      }
      frames.push(frame);
    }
    turn.frames = frames;
    if (turn.reasoning <= this.reasoningCap) return;
    const at = lastIndex(frames, (f) => f.type === 'planner_thinking_delta');
    const kept = frames[at] as Frame<'planner_thinking_delta'>;
    const text = tail(kept.text.startsWith(REASONING_CUT) ? kept.text.slice(REASONING_CUT.length) : kept.text, Math.max(0, this.reasoningCap - REASONING_CUT.length));
    frames[at] = { ...kept, text: REASONING_CUT + text };
    turn.reasoning = REASONING_CUT.length + text.length;
  }
}

type TranscriptWrittenEntries = Frame<'transcript_written'>['entries'];

function lastIndex(frames: readonly PlannerTurnFrame[], test: (frame: PlannerTurnFrame) => boolean): number {
  for (let i = frames.length - 1; i >= 0; i--) if (test(frames[i])) return i;
  return -1;
}

/** The last `length` characters of `text`, never starting inside a surrogate pair. */
function tail(text: string, length: number): string {
  let from = Math.max(0, text.length - length);
  const code = text.charCodeAt(from);
  if (from > 0 && code >= 0xdc00 && code <= 0xdfff) from++;
  return text.slice(from);
}

function sameLane(a: PlannerTurnFrame, b: PlannerTurnFrame): boolean {
  return a.type !== 'planner_thinking_delta' || b.type !== 'planner_thinking_delta' || a.subagentId === b.subagentId;
}
