import type { InputEvent, MouseInputEvent } from 'electron';
import { DAEMON_ROUTES } from '@ordewell/core/plan-utils';
import { activityTeller } from '@ordewell/core/daemon-client';
import type { DaemonRequest } from '../shared/routes';

const { method, path } = DAEMON_ROUTES['server.active'];

/**
 * Says that somebody is using a window of this app, so no phone is told of what
 * they can see for themselves (ADR-0088): to this computer's daemon, and for a
 * folder on another machine to that one's too, whose phones follow its sessions.
 */
export class Presence {
  private readonly tellers = new Map<string | undefined, () => void>();
  private pointer = '';

  /** `call` reaches the daemon of `host`, or this computer's. */
  constructor(private readonly call: (host: string | undefined, request: DaemonRequest) => Promise<unknown>) {}

  /** The window in front took `input`; `host` is the machine whose folder it shows. */
  used(input: InputEvent, host?: string): void {
    if (!this.byHand(input)) return;
    this.tell(undefined);
    if (host !== undefined) this.tell(host);
  }

  /** The page moving under a pointer at rest is told as the pointer moving. */
  private byHand(input: InputEvent): boolean {
    if (!/^(mouse(Move|Enter|Leave)|pointer(Move|RawUpdate))$/.test(input.type)) return true;
    const { globalX, globalY, x, y } = input as MouseInputEvent;
    const at = `${globalX ?? x},${globalY ?? y}`;
    const moved = at !== this.pointer && this.pointer !== '';
    this.pointer = at;
    return moved;
  }

  private tell(host: string | undefined): void {
    let teller = this.tellers.get(host);
    if (!teller) {
      teller = activityTeller(() => this.call(host, { method, path }));
      this.tellers.set(host, teller);
    }
    teller();
  }
}
