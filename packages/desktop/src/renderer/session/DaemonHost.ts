import { DaemonSessionHost, type Confirm, type DaemonSessionHostOptions } from '@ordewell/ui/host';
import { confirm as askInWindow } from './ConfirmDialog';
import { desktopHostEnv, type DesktopDialogs } from './desktopHostEnv';
import { electronTransport } from './electronTransport';
import { revealTask as revealInPlan } from './selection';
import { onCheckoutChange } from '../views/checkout/checkoutEvents';

// The session logic is ui's, shared with every host; the frame's views read these names from here.
export type { Confirm, HeldLink, Reviewer, SessionNavigator, SessionSnapshotView, TakeOverOutcome } from '@ordewell/ui/host';

/** What a host may replace in a test, or let the window supply in the app. */
export type DaemonHostOptions = DaemonSessionHostOptions & Pick<DesktopDialogs, 'askForKey' | 'openLogin'>;

/** A daemon that stopped is started again within seconds; past this the words are better back with the person. */
const LOST_WAIT_MS = 30_000;

/**
 * One workspace's session in the desktop window: ui's {@link DaemonSessionHost}
 * over main's daemon bridge, asking in the window's own dialogs, with the
 * plan panel's selection, which is the frame's.
 */
export class DaemonHost extends DaemonSessionHost {
  private readonly offCheckout: () => void;

  constructor(workspace: string, ask: Confirm = askInWindow, options: DaemonHostOptions = {}) {
    const { askForKey, openLogin, ...timings } = options;
    super(workspace, electronTransport, desktopHostEnv({
      confirm: ask,
      ...(askForKey ? { askForKey } : {}),
      ...(openLogin ? { openLogin } : {}),
    }), { lostWaitMs: LOST_WAIT_MS, ...timings });
    this.offCheckout = onCheckoutChange(() => this.checkoutChanged());
  }

  override release(): void {
    this.offCheckout();
    super.release();
  }

  // Declared again one prototype up from an instance: vitest's spy on a getter looks for it only there, and restores it wrongly otherwise.
  override get sessionId(): string {
    return super.sessionId;
  }

  /**
   * Show a task where the plan lists it: selected, its card open, scrolled
   * into view in the plan panel. Only a chat earns a tab of its own. With
   * `checkpoint`, the panel shows the task's checkpoint question instead.
   */
  revealTask(taskId: string, options?: { checkpoint?: boolean }): void {
    revealInPlan(this, taskId, options);
    this.navigator?.showPlan();
  }
}

const hosts = new Map<string, DaemonHost>();

/** The workspace's one session host: the plan pane, the planner and the task tabs all read the same. */
export function daemonHost(workspace: string): DaemonHost {
  let host = hosts.get(workspace);
  if (!host) {
    host = new DaemonHost(workspace);
    hosts.set(workspace, host);
  }
  return host;
}

/** Tests start from no host. */
export function resetDaemonHosts(): void {
  for (const host of hosts.values()) host.release();
  hosts.clear();
}
