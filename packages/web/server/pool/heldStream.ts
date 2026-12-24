import { coalesceTaskLog, type SessionMessage, type SessionNotice, type TaskLogEvent } from '@ordewell/core';

type Told = SessionMessage | SessionNotice;
type Of<T extends SessionMessage['type']> = Extract<SessionMessage, { type: T }>;
/** What streams: more of the same follows it, and nobody has to act on it. */
type Streamed = Of<'planner_text_delta' | 'planner_thinking_delta' | 'plan_token' | 'task_output' | 'task_log'>;

/**
 * A socket holding more than this unsent is not keeping up: its client's event
 * loop is busy or its link is slow. A frame is a few kilobytes and a status
 * update with a large plan some tens, so this is dozens of frames behind,
 * never a client that is merely mid-burst, and a quiet session never reaches
 * it. Output is merged only once one socket of a session is past it.
 */
export const SLOW_SOCKET_BYTES = 1024 * 1024;

/**
 * How long a stream gathers: long enough to fold a reply's 30 events a second
 * into 4 frames, short enough to read as live.
 */
export const WINDOW_MS = 250;

/**
 * What a stream holds at most, as the bytes of its frames: half of what one
 * relay frame carries, so gathering never makes a frame that has to be cut.
 */
export const MAX_HELD_BYTES = 32 * 1024;

/**
 * How often a metered session is told that its planner lives, a word with
 * nothing in it that a harness's every line of output causes. The surfaces
 * that wait for it give up after a minute of silence at the soonest.
 */
const ALIVE_MS = 5_000;

/** The events of a task's log that stream. Any other may be an approval, an error or a turn's end, and goes out at once. */
const STREAMED_EVENTS: ReadonlySet<TaskLogEvent['type']> = new Set([
  'text_delta', 'text', 'thinking_delta', 'thinking', 'tool_call', 'tool_result', 'script_output', 'command_output',
]);

/** The sockets of one stream, asked as each message comes. */
export interface Audience {
  /** One of them is behind a relay that counts each frame. */
  metered(): boolean;
  /** One of them holds more than {@link SLOW_SOCKET_BYTES}. */
  behind(): boolean;
}

interface Held {
  workspace: string | undefined;
  /** In the order each was begun. */
  messages: Streamed[];
  bytes: number;
  /** Ends the window. A stream with a window open told something less than a window ago. */
  timer: ReturnType<typeof setTimeout>;
}

/**
 * What streams in a session, or in a child plan, and no frame carries yet, per
 * stream key. Pieces that continue one another are told as one ordinary
 * message, numbered when it goes out, so the numbers a client sees stay
 * unbroken and it appends the same text in the same order.
 *
 * Two things ask for it: a socket that fell behind, for task output alone, and
 * a metered one (a phone's), for all that streams. The first piece after a
 * quiet moment is told at once, what follows within the window is gathered,
 * and whatever does not stream ends the wait: the caller flushes before it
 * tells that, so nothing ever passes what came before it.
 */
export class HeldStreams {
  private readonly streams = new Map<string, Held>();
  private readonly aliveAt = new Map<string, number>();

  constructor(private readonly tell: (key: string, workspace: string | undefined, message: Told) => void) {}

  /** Whether `message` is dealt with here. When not, the caller flushes and tells it. */
  hold(key: string, workspace: string | undefined, message: Told, audience: Audience): boolean {
    if (message.type === 'planner_liveness') return audience.metered() && this.alive(key, workspace, message);
    if (!isStreamed(message)) return false;
    let held = this.streams.get(key);
    // Another workspace's session took the id: what the one before it said is over.
    if (held && held.workspace !== workspace) {
      this.end(key);
      held = undefined;
    }
    const metered = audience.metered();
    const output = message.type === 'task_output' && ((held?.messages.length ?? 0) > 0 || audience.behind());
    if (!metered && !output) return false;
    const bytes = Buffer.byteLength(JSON.stringify(message));
    if (held && held.bytes + bytes > MAX_HELD_BYTES) this.flush(key);
    if (bytes > MAX_HELD_BYTES) return false;
    if (!held) {
      held = { workspace, messages: [], bytes: 0, timer: this.window(key) };
      this.streams.set(key, held);
      // Nothing was told for a window: this piece is not made to wait for more.
      if (!output) return false;
    }
    add(held.messages, message);
    held.bytes += bytes;
    return true;
  }

  /** Tells what is held, if anything. Called before anything else of the stream is told, and before its position is read. */
  flush(key: string): void {
    const held = this.streams.get(key);
    if (!held) return;
    const { messages, workspace } = held;
    held.messages = [];
    held.bytes = 0;
    for (const message of messages) this.tell(key, workspace, message);
  }

  /** Tells what is held and forgets the stream: its session is over. */
  end(key: string): void {
    this.flush(key);
    clearTimeout(this.streams.get(key)?.timer);
    this.streams.delete(key);
    this.aliveAt.delete(key);
  }

  /** Nothing shows it, so it passes what is held and does not end the wait. */
  private alive(key: string, workspace: string | undefined, message: Of<'planner_liveness'>): true {
    const now = Date.now();
    const last = this.aliveAt.get(key);
    if (last === undefined || now - last >= ALIVE_MS || now < last) {
      this.aliveAt.set(key, now);
      this.tell(key, workspace, message);
    }
    return true;
  }

  private window(key: string): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      const held = this.streams.get(key);
      if (!held) return;
      if (held.messages.length === 0) {
        this.streams.delete(key);
        return;
      }
      held.timer = this.window(key);
      this.flush(key);
    }, WINDOW_MS);
    timer.unref?.();
    return timer;
  }
}

function isStreamed(message: Told): message is Streamed {
  switch (message.type) {
    case 'planner_text_delta':
    case 'planner_thinking_delta':
    case 'plan_token':
    case 'task_output':
      return true;
    case 'task_log':
      return message.events.every((event) => STREAMED_EVENTS.has(event.type));
    default:
      return false;
  }
}

/**
 * What a message is drawn in: the planner's own words, one subagent's thinking,
 * one task's output or one task's log. Two pieces of different ones may pass
 * each other, since what is drawn is the same either way: a subagent is
 * announced before it thinks, so its block has its place already.
 */
function placeOf(message: Streamed): string {
  if (message.type === 'task_output') return `output ${message.taskId}`;
  if (message.type === 'task_log') return `log ${message.taskId}`;
  if (message.type === 'planner_thinking_delta' && message.subagentId !== undefined) return `subagent ${message.subagentId}`;
  return 'planner';
}

/** Adds `next` to the last message held for its place when it goes on from that one, and after all of them when not. */
function add(messages: Streamed[], next: Streamed): void {
  const place = placeOf(next);
  let at = messages.length - 1;
  while (at >= 0 && placeOf(messages[at]) !== place) at -= 1;
  const joined = at < 0 ? undefined : join(messages[at], next);
  if (joined) messages[at] = joined;
  else messages.push(next);
}

/** Two messages as the one that draws the same, or undefined when `next` starts something else. */
function join(last: Streamed, next: Streamed): Streamed | undefined {
  if (last.type === 'task_output' && next.type === 'task_output') return { ...last, text: last.text + next.text };
  if (last.type === 'task_log' && next.type === 'task_log') {
    return last.attempt === next.attempt ? { ...last, events: coalesceTaskLog([...last.events, ...next.events]) } : undefined;
  }
  if (last.type === 'plan_token' && next.type === 'plan_token') return sameSegment(last, next) ? { ...last, token: last.token + next.token } : undefined;
  if (last.type === 'planner_text_delta' && next.type === 'planner_text_delta') return sameSegment(last, next) ? { ...last, text: last.text + next.text } : undefined;
  if (last.type === 'planner_thinking_delta' && next.type === 'planner_thinking_delta') {
    return sameSegment(last, next) && last.subagentId === next.subagentId ? { ...last, text: last.text + next.text } : undefined;
  }
  return undefined;
}

function sameSegment(a: { turnId?: string; segmentId?: string }, b: { turnId?: string; segmentId?: string }): boolean {
  return a.turnId === b.turnId && a.segmentId === b.segmentId;
}
