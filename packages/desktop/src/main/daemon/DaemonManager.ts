import type { DaemonProbe, DaemonStopOutcome } from '@ordewell/core/daemon-client';
import type { ActionResult, DaemonStatus } from '../../shared/bridge';
import { decideAttach, type AttachDecision, type Holding } from './attachPlan';
import type { LiveRun } from './liveRuns';

/** A daemon this app started: a utility process in production, anything in a test. */
export interface OwnedProcess {
  readonly pid: number | undefined;
  onExit(cb: (code: number) => void): void;
  /** Ask it to stop and wait for it to go. */
  stop(): Promise<void>;
}

export interface DaemonManagerDeps {
  port: number;
  app: { version: string; contract: number };
  probe(port: number): Promise<DaemonProbe>;
  fork(port: number): OwnedProcess;
  /** Stop a daemon this app did not start, the way `ordewell stop --server` does. */
  stopExternal(port: number): Promise<DaemonStopOutcome>;
  /** Runs live on the connected daemon; undefined when that cannot be told. */
  liveRuns(): Promise<LiveRun[] | undefined>;
  logPath: string;
  /**
   * The PID the port's PID file names, or undefined when it names none. The
   * daemon writes that file only once it listens (web `daemon.ts`), so a
   * start waits on it and then asks over HTTP once, rather than polling the
   * port. Absent, a start is polled over HTTP throughout.
   */
  pidFileOwner?: (port: number) => Promise<number | undefined>;
  /** Defaults to setTimeout; a test drives it by hand. */
  setTimer?: (fn: () => void, ms: number) => () => void;
  readyTimeoutMs?: number;
  pollMs?: number;
  /** How often a start reads the PID file while it waits for its child to listen. */
  listenPollMs?: number;
  heartbeatMs?: number;
  reconnectMs?: number;
}

const defaultTimer = (fn: () => void, ms: number): (() => void) => {
  const handle = setTimeout(fn, ms);
  return () => clearTimeout(handle);
};

/**
 * Finds the daemon, attaches to it or starts the bundled one, and keeps the
 * windows told which (ADR-0063 H2, H3). The decision itself is
 * `decideAttach`; this class owns what follows from it: the process it
 * started, the probes while a daemon is away, and the restart a mismatch
 * offers.
 */
export class DaemonManager {
  private status: DaemonStatus;
  private holding: Holding = 'none';
  private child: OwnedProcess | undefined;
  private restartedUnasked = false;
  private restartedForMismatch = false;
  private shuttingDown = false;
  private cancelTimer: (() => void) | undefined;
  private connecting: Promise<void> | undefined;
  private starting: Promise<void> | undefined;
  private attempt = 0;
  private readonly listeners = new Set<(status: DaemonStatus) => void>();
  private readonly setTimer: (fn: () => void, ms: number) => () => void;
  private readonly readyTimeoutMs: number;
  private readonly pollMs: number;
  private readonly listenPollMs: number;
  private readonly heartbeatMs: number;
  private readonly reconnectMs: number;

  constructor(private readonly deps: DaemonManagerDeps) {
    this.status = { state: 'connecting', port: deps.port };
    this.setTimer = deps.setTimer ?? defaultTimer;
    this.readyTimeoutMs = deps.readyTimeoutMs ?? 15_000;
    this.pollMs = deps.pollMs ?? 250;
    this.listenPollMs = deps.listenPollMs ?? 50;
    this.heartbeatMs = deps.heartbeatMs ?? 5_000;
    this.reconnectMs = deps.reconnectMs ?? 2_000;
  }

  get port(): number {
    return this.deps.port;
  }

  current(): DaemonStatus {
    return this.status;
  }

  /** Whether quitting this app stops the daemon, and every run in it (ADR-0063 H5). */
  get owned(): boolean {
    return this.holding === 'owned';
  }

  isConnected(): boolean {
    return this.status.state === 'connected';
  }

  /** Runs live on the connected daemon, or undefined when that cannot be told. */
  liveRuns(): Promise<LiveRun[] | undefined> {
    return this.deps.liveRuns();
  }

  onStatus(listener: (status: DaemonStatus) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The first probe, and the same probe again behind *Retry now*. */
  async connect(): Promise<void> {
    if (this.shuttingDown) return;
    if (this.connecting) return this.connecting;
    if (this.starting) return this.starting;
    const connection = this.connectOnce();
    this.connecting = connection;
    try {
      await connection;
    } finally {
      if (this.connecting === connection) this.connecting = undefined;
    }
  }

  private async connectOnce(): Promise<void> {
    this.clearTimer();
    if (this.status.state !== 'reconnecting') this.set({ state: 'connecting', port: this.port });
    await this.apply(decideAttach(await this.probeHeldPort(), this.deps.app.contract, this.holding));
  }

  /**
   * The port probed, and probed once more before a stranger is believed where
   * this app's attached daemon was. A daemon killed as it is asked resets the
   * connection instead of refusing it, for the moment its sockets take to
   * close, and a probe in that moment reads as something else on the port:
   * believed, it would show *Port taken*, which waits for the user, rather
   * than *Reconnecting*, which goes on probing.
   */
  private async probeHeldPort(): Promise<DaemonProbe> {
    const probe = await this.deps.probe(this.port);
    if (probe.kind !== 'unverifiable' || this.holding !== 'attached') return probe;
    await this.sleep(this.pollMs);
    return this.deps.probe(this.port);
  }

  async retry(): Promise<ActionResult> {
    await this.connect();
    return { ok: true };
  }

  /** *Start a daemon*: only once the port is free again and the app did not own the one that left. */
  async start(): Promise<ActionResult> {
    if (this.status.state !== 'reconnecting' && this.status.state !== 'failed') {
      return { ok: false, message: 'There is nothing to start: a daemon is already answering, or the port is held.' };
    }
    this.clearTimer();
    const probe = await this.deps.probe(this.port);
    if (probe.kind !== 'unreachable') {
      await this.apply(decideAttach(probe, this.deps.app.contract, this.holding));
      return { ok: false, message: `Port ${this.port} is answering again; reconnected instead of starting another.` };
    }
    this.restartedUnasked = false;
    await this.startOwned();
    return this.isConnected() ? { ok: true } : { ok: false, message: this.describeFailure() };
  }

  /**
   * *Restart daemon* on a mismatch (H3): refused while a run is live there,
   * since stopping that daemon stops the run, and refused when that cannot be
   * told, for the same reason. A run another host holds goes on without it.
   * The daemon's own word on its work (`/api/server`'s `live`, ADR-0048) is
   * asked too: a daemon of another version may list no run it holds, and
   * stopping it would cut one off all the same.
   */
  async restart(): Promise<ActionResult> {
    if (this.status.state !== 'mismatch') return { ok: false, message: 'Only a daemon of another version is restarted.' };
    const live = await this.deps.liveRuns();
    if (live === undefined) {
      return { ok: false, message: 'Could not tell whether a run is live on that daemon, so it was left running.' };
    }
    const here = live.filter((run) => !run.elsewhere);
    if (here.length > 0) {
      const names = here.map((run) => `“${run.goal}” in ${run.workspace}`).join(', ');
      return { ok: false, message: `A run is live on that daemon (${names}), so it can't restart now.` };
    }
    const probe = await this.deps.probe(this.port);
    if (probe.kind === 'daemon' && probe.identity.live === true) {
      return { ok: false, message: 'Work is under way on that daemon (a run or a planner turn), so it can\'t restart now.' };
    }

    const outcome = await this.deps.stopExternal(this.port);
    if (outcome.kind === 'unverifiable') {
      return { ok: false, message: `The daemon on :${this.port} could not name its own process, so nothing was signalled. Stop it with \`ordewell stop --server\`.` };
    }
    if (outcome.kind === 'not-permitted') {
      return { ok: false, message: `The daemon on :${this.port} (PID ${outcome.pid}) runs elevated or as another account, and did not stop when asked. Stop it from the session that started it, or an elevated terminal, with \`ordewell stop --server\`.` };
    }
    if (outcome.kind === 'no-pid-file' || outcome.kind === 'unreadable-pid-file') {
      return { ok: false, message: `No PID file names the daemon on :${this.port}. Stop it with \`ordewell stop --server\`, then retry.` };
    }
    if (!(await this.waitUntilFree())) {
      return { ok: false, message: `The daemon on :${this.port} was asked to stop and is still answering.` };
    }
    this.holding = 'none';
    this.restartedUnasked = false;
    await this.startOwned();
    return this.isConnected() ? { ok: true } : { ok: false, message: this.describeFailure() };
  }

  /** A request or socket found nothing listening: probe now instead of at the next heartbeat. */
  noteUnreachable(): void {
    if (this.status.state !== 'connected' || this.holding !== 'attached') return;
    void this.connect();
  }

  /** On quit: an owned daemon stops with the app, an attached one is left running (H5). */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.clearTimer();
    const child = this.child;
    this.child = undefined;
    if (child) await child.stop();
  }

  /**
   * A shutdown whose quit never came, as when an update did not install: the
   * app is still open, so find the daemon again, or start one where the app
   * stopped its own.
   */
  async resume(): Promise<void> {
    if (!this.shuttingDown) return;
    this.shuttingDown = false;
    if (this.holding === 'owned') this.holding = 'none';
    this.restartedUnasked = false;
    await this.connect();
  }

  private async apply(decision: AttachDecision): Promise<void> {
    if (this.shuttingDown) return;
    switch (decision.action) {
      case 'attach':
        // A daemon that answers while this app's child is up is that child:
        // startOwned only reaches here once the PIDs agree.
        if (this.holding !== 'owned') this.holding = 'attached';
        this.attempt = 0;
        this.restartedForMismatch = false;
        this.set({
          state: 'connected',
          port: this.port,
          owned: this.holding === 'owned',
          daemon: { contract: decision.contract, ...(decision.version !== undefined ? { version: decision.version } : {}) },
        });
        if (this.holding === 'attached') this.scheduleHeartbeat();
        return;
      case 'own':
        await this.startOwned();
        return;
      case 'reconnect':
        this.attempt += 1;
        this.set({ state: 'reconnecting', port: this.port, attempt: this.attempt, canStart: true });
        this.cancelTimer = this.setTimer(() => { void this.connect(); }, this.reconnectMs);
        return;
      case 'mismatch':
        if (decision.restart) {
          await this.stopChild();
          // The bundled entry answers the same way each time it starts, so a
          // second mismatch is a broken build, not a stale daemon: show it
          // rather than restart in a loop.
          if (this.restartedForMismatch) {
            this.fail(`The bundled daemon speaks contract ${decision.contract ?? 'none'}; this app was built for ${this.deps.app.contract}.`);
            return;
          }
          this.restartedForMismatch = true;
          await this.startOwned();
          return;
        }
        this.set({
          state: 'mismatch',
          port: this.port,
          daemon: {
            ...(decision.version !== undefined ? { version: decision.version } : {}),
            ...(decision.contract !== undefined ? { contract: decision.contract } : {}),
          },
          app: this.deps.app,
        });
        return;
      case 'unauthorized':
        this.set({ state: 'unauthorized', port: this.port, tokenPresented: decision.tokenPresented });
        return;
      case 'port-taken':
        this.set({ state: 'port-taken', port: this.port });
        return;
    }
  }

  private async startOwned(): Promise<void> {
    // A contract mismatch stops its child before replacing it. That new
    // startup must not wait on the startup whose mismatch it is resolving.
    if (this.starting && this.child) return this.starting;
    const startup = this.startOnce();
    this.starting = startup;
    try {
      await startup;
    } finally {
      if (this.starting === startup) this.starting = undefined;
    }
  }

  private async startOnce(): Promise<void> {
    if (this.shuttingDown) return;
    this.set({ state: 'connecting', port: this.port, starting: true, logPath: this.deps.logPath });
    let child: OwnedProcess;
    try {
      child = this.deps.fork(this.port);
    } catch (err) {
      this.fail(err instanceof Error ? err.message : String(err));
      return;
    }
    this.child = child;
    let exited = false;
    child.onExit(() => {
      exited = true;
      this.onChildExit(child);
    });

    const deadline = Date.now() + this.readyTimeoutMs;
    // Nothing is asked over TCP until the child says it listens: its PID in
    // the port's PID file. A child that exits, and the deadline, end the wait
    // too, and the probe below then judges the port exactly as it always has.
    let listening = this.deps.pidFileOwner === undefined;
    while (!this.shuttingDown) {
      if (!listening) {
        listening = exited || Date.now() >= deadline || await this.listens(child);
        if (!listening) {
          await this.sleep(this.listenPollMs);
          continue;
        }
      }
      const probe = await this.deps.probe(this.port);
      if (probe.kind === 'daemon' && probe.identity.pid === child.pid) {
        this.holding = 'owned';
        await this.apply(decideAttach(probe, this.deps.app.contract, 'owned'));
        return;
      }
      if (exited || probe.kind === 'unverifiable') {
        // The child lost the port, most often to a daemon another client
        // started in the same moment: judge whatever holds it now, as a
        // stranger, and never try to take it again from here.
        if (this.child === child) this.child = undefined;
        if (probe.kind === 'unreachable') {
          this.fail('The bundled daemon exited before it answered.');
          return;
        }
        this.holding = 'none';
        await this.apply(decideAttach(probe, this.deps.app.contract, 'none'));
        return;
      }
      if (Date.now() >= deadline) {
        // Giving the child up means stopping it: left running, a later Retry
        // would find it answering and call this app's own daemon someone
        // else's, or fork a second one beside it.
        await this.stopChild();
        if (probe.kind === 'unauthorized') {
          await this.apply(decideAttach(probe, this.deps.app.contract, 'none'));
          return;
        }
        this.fail(`The bundled daemon did not answer within ${Math.round(this.readyTimeoutMs / 1000)}s.`);
        return;
      }
      await this.sleep(this.pollMs);
    }
  }

  /**
   * Whether the port's PID file names this child. A file left by a daemon that
   * died names another PID, and one another client's daemon wrote names its
   * own: neither is this child listening.
   */
  private async listens(child: OwnedProcess): Promise<boolean> {
    const pid = child.pid;
    if (pid === undefined || !this.deps.pidFileOwner) return false;
    try {
      return (await this.deps.pidFileOwner(this.port)) === pid;
    } catch {
      return false;
    }
  }

  private onChildExit(child: OwnedProcess): void {
    if (this.shuttingDown || this.child !== child) return;
    this.child = undefined;
    this.holding = 'none';
    // A daemon that crashes once is started again; one that keeps crashing is
    // shown with its log rather than restarted in a loop.
    if (!this.restartedUnasked && this.status.state === 'connected') {
      this.restartedUnasked = true;
      void this.startOwned();
      return;
    }
    if (this.status.state === 'connected') this.fail('The daemon this app started has exited.');
  }

  private async stopChild(): Promise<void> {
    const child = this.child;
    this.child = undefined;
    this.holding = 'none';
    if (child) await child.stop();
  }

  private async waitUntilFree(): Promise<boolean> {
    const deadline = Date.now() + this.readyTimeoutMs;
    while (Date.now() < deadline) {
      if ((await this.deps.probe(this.port)).kind === 'unreachable') return true;
      await this.sleep(this.pollMs);
    }
    return false;
  }

  private scheduleHeartbeat(): void {
    this.clearTimer();
    this.cancelTimer = this.setTimer(() => {
      void this.probeHeldPort().then((probe) => {
        if (this.status.state !== 'connected' || this.holding !== 'attached') return;
        return this.apply(decideAttach(probe, this.deps.app.contract, 'attached'));
      });
    }, this.heartbeatMs);
  }

  private fail(message: string): void {
    this.set({ state: 'failed', port: this.port, message, logPath: this.deps.logPath });
  }

  private describeFailure(): string {
    return this.status.state === 'failed' ? `${this.status.message} Check ${this.status.logPath}.` : `The daemon is ${this.status.state}.`;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => { this.setTimer(resolve, ms); });
  }

  private clearTimer(): void {
    this.cancelTimer?.();
    this.cancelTimer = undefined;
  }

  private set(status: DaemonStatus): void {
    this.status = status;
    for (const listener of this.listeners) listener(status);
  }
}
