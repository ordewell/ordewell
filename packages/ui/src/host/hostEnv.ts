import type { ClientSurface } from '@ordewell/core';
import type { ConfirmationRequest } from './confirmations';
import type { KeyEntryAnswer, KeyEntryRequest } from './keyEntry';

export type Confirm = <C extends string>(request: ConfirmationRequest<C>) => Promise<C | null>;

/** An agent's login, running where the person can see and type into it (ADR-0052). */
export interface LoginSession {
  /** Settles when the login process or the place it runs in ends: its exit code, if it had one. */
  ended: Promise<number | void>;
}

/** A small value a host keeps across sessions and restarts: the plan dock's height. */
export interface HostStorage {
  get(key: string): string | null;
  set(key: string, value: string): void;
}

/**
 * What only the host drawing the session can do, as against what the daemon
 * does ({@link DaemonTransport}): ask the person, open what lies outside the
 * session, and say what host it is. Opening a task, a file or a panel is the
 * frame's own (`SessionNavigator`), set once the frame has drawn.
 */
export interface HostEnv {
  /** Which client this is, as the planner's surface controls name it (ADR-0030). */
  surface: ClientSurface;
  /** The host in a sentence, for what it does not offer: "… is not available in {appName} yet". */
  appName: string;
  /** Ask one of ui's confirmations; null is no answer, which every caller reads as no. */
  confirm: Confirm;
  /** Ask for one vendor's key. The answer goes straight to the daemon's settings route and is never kept. */
  askForKey(request: KeyEntryRequest): Promise<KeyEntryAnswer | null>;
  /** Open an agent's login; throws with why when the host has nowhere to run it. */
  openLogin(runner: string, label: string): Promise<LoginSession>;
  /** Open a link the chat drew outside the host, as the host's own policy allows. */
  openExternal(url: string): void;
  storage: HostStorage;
  /** The host came to the front: what failed to list is read again (ADR-0040). Returns the unsubscribe. */
  onFocus(listener: () => void): () => void;
  /** Claim the workspace's one-time `ordewell report` hint: true the first time only. Absent shows it never. */
  claimShareHint?(workspace: string): Promise<boolean>;
}
