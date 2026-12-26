import type { RelayLink } from './relayLink';
import type { RemoteAccess } from './remoteAccess';

/** How soon a daemon that holds the link leaves once another daemon turned the switch off. */
const ON_LOOK_MS = 1_000;
/** While it is off another daemon may turn it on, and holds the link itself: this one is only to take over later. */
const OFF_LOOK_MS = 10_000;

/**
 * Keeps this daemon's {@link RelayLink} to what {@link RemoteAccess} says, so
 * the switch works on daemons that run already: a link while it is on, and
 * none, not even a file, while it is off.
 */
export class LinkKeeper {
  private link: RelayLink | undefined;
  private leaving: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;

  constructor(private readonly access: RemoteAccess, private readonly make: (relay: string, bySwitch: boolean) => RelayLink) {}

  /** Follows the switch from now on. */
  start(): void {
    this.follow();
  }

  /** An invite, the list or the switch changed here. */
  look(): void {
    this.follow();
    this.link?.look();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await Promise.all([this.leaving, this.link?.stop()]);
  }

  private follow(): void {
    if (this.stopped) return;
    const { relay } = this.access;
    if (relay && 'url' in relay) {
      if (!this.link) {
        this.link = this.make(relay.url, relay.bySwitch === true);
        this.link.start();
      }
    } else if (this.link) {
      this.leaving = this.link.stop();
      this.link = undefined;
    }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.follow(), this.link ? ON_LOOK_MS : OFF_LOOK_MS);
    this.timer.unref();
  }
}
