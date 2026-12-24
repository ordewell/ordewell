import type { WebSocket } from 'ws';
import type { ChildFrame, ChildPlanHandle, RunSnapshotFrame, SessionFrame, StreamStamp } from '@ordewell/core';
import { HeldStreams, SLOW_SOCKET_BYTES, type Audience } from './heldStream';
import type { StreamSequence } from './streamSequence';

interface Watched {
  sockets: Set<WebSocket>;
  /** The root's. */
  workspace: string | undefined;
  stop(): void;
}

/**
 * The sockets on a child plan (ADR-0055 D20): a child's frames reach only those
 * watching it, numbered on a count of its own. The count outlives every watcher
 * and every Session of the root, so a socket that comes back never sees the
 * numbers go backward. The child's words stay on these sockets: no frame of
 * theirs enters the root's stream.
 */
export class ChildStreams {
  private readonly watched = new Map<string, Watched>();
  private readonly held = new HeldStreams((key, _workspace, frame) => this.tell(key, frame));

  constructor(
    private readonly sequence: StreamSequence,
    private readonly hears: (ws: WebSocket, workspace: string | undefined) => boolean,
    private readonly metered: (ws: WebSocket) => boolean,
  ) {}

  /**
   * Snapshot and watching in one turn, as a root's socket has them: no frame can
   * fall between. `workspace` is the root's: its later frames reach only sockets allowed to hear it.
   */
  join(rootId: string, childId: string, child: ChildPlanHandle, ws: WebSocket, workspace: string | undefined): void {
    if (ws.readyState !== ws.OPEN) return;
    const key = keyOf(rootId, childId);
    const view = child.view();
    ws.send(JSON.stringify({ type: 'connected', sessionId: childId }));
    ws.send(JSON.stringify({
      type: 'run_snapshot', sessionId: childId, view: view.run, approvals: [], ...this.position(rootId, childId),
    } satisfies RunSnapshotFrame));
    if (view.plannerCompaction) ws.send(JSON.stringify(view.plannerCompaction satisfies SessionFrame));
    const watching = this.watched.get(key);
    if (watching) {
      watching.sockets.add(ws);
      return;
    }
    this.watched.set(key, { sockets: new Set([ws]), workspace, stop: child.watch((frame) => this.send(key, frame)) });
  }

  leave(rootId: string, childId: string, ws: WebSocket): void {
    const key = keyOf(rootId, childId);
    const watching = this.watched.get(key);
    if (!watching) return;
    watching.sockets.delete(ws);
    if (watching.sockets.size === 0) this.drop(key, watching);
  }

  position(rootId: string, childId: string): StreamStamp {
    const key = keyOf(rootId, childId);
    // The child already holds what is held back here: told now, it is at or below the position, and drawn once.
    this.held.flush(key);
    return this.sequence.position(key);
  }

  closeRoot(rootId: string, code: number): void {
    for (const [key, watching] of this.watched) {
      if (!key.startsWith(keyOf(rootId, ''))) continue;
      this.drop(key, watching);
      for (const ws of watching.sockets) {
        if (ws.readyState === ws.OPEN) ws.close(code, 'Child plan closed');
      }
    }
  }

  private send(key: string, frame: ChildFrame): void {
    const audience: Audience = {
      metered: () => this.listening(key).some(this.metered),
      behind: () => this.listening(key).some((ws) => ws.bufferedAmount > SLOW_SOCKET_BYTES),
    };
    if (this.held.hold(key, this.watched.get(key)?.workspace, frame, audience)) return;
    this.held.flush(key);
    this.tell(key, frame);
  }

  private tell(key: string, frame: ChildFrame): void {
    const payload = JSON.stringify({ ...frame, ...this.sequence.next(key) } satisfies SessionFrame);
    for (const ws of this.listening(key)) ws.send(payload);
  }

  private listening(key: string): WebSocket[] {
    const watching = this.watched.get(key);
    return watching ? [...watching.sockets].filter((ws) => ws.readyState === ws.OPEN && this.hears(ws, watching.workspace)) : [];
  }

  private drop(key: string, watching: Watched): void {
    watching.stop();
    this.held.end(key);
    this.watched.delete(key);
  }
}

// A root's own stream is keyed by its bare id, which never holds a NUL: the two never share a count.
const keyOf = (rootId: string, childId: string) => `${rootId}\0${childId}`;
