import type { ConnectStep, RemoteConnectResult, RemoteDaemon, RemoteFolder, RemoteInstallOffer, RemoteInstallResult, RemoteOs } from '@ordewell/core/daemon-client';
import type { ActionResult, DaemonStatus, RemoteConnectView } from '../../shared/bridge';
import type { HolderProxy } from '../daemon/holders';

export interface RemoteMachinesDeps {
  /** `connectRemote` over the system's ssh (core's remote module). */
  connect(target: string, onStep: (step: ConnectStep) => void): Promise<RemoteConnectResult>;
  /** `installRemote` over the same ssh: runs the install or update a failed connect offered, streams its output, and connects again. */
  install(target: string, offer: RemoteInstallOffer, onOutput: (line: string) => void): Promise<RemoteInstallResult>;
  listFolder(target: string, path: string, os: RemoteOs): Promise<RemoteFolder>;
  /** `restartRemoteDaemon` over the same ssh: restarts that machine's daemon and connects to the new one. */
  restart(target: string): Promise<RemoteConnectResult>;
  /** A proxy through the forward, naming the remote port in `Host` and presenting the remote token. */
  proxyOf(connection: RemoteDaemon): HolderProxy;
}

interface Machine {
  connection?: RemoteDaemon;
  proxy?: HolderProxy;
  status: DaemonStatus;
  pending?: Promise<RemoteConnectView>;
  /** What the last failed connect offered to run there, once the person says so; it is used up by running it. */
  offer?: RemoteInstallOffer;
  /** A window has used it, so it closes once none does; until then it is the picker's. */
  held: boolean;
}

/**
 * The machines this app is connected to over ssh (ADR-0084), one forward per
 * machine, shared by its windows. Main holds each remote daemon's token as it
 * holds the local one (ADR-0063 H4). Closing a connection ends the forward
 * only: the remote daemon and its runs go on (M1, M4).
 */
export class RemoteMachines {
  private readonly machines = new Map<string, Machine>();
  private readonly listeners = new Set<(target: string, status: DaemonStatus) => void>();

  constructor(private readonly deps: RemoteMachinesDeps) {}

  onStatus(listener: (target: string, status: DaemonStatus) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  status(target: string): DaemonStatus {
    return this.machines.get(target)?.status ?? { state: 'failed', port: 0, message: `Not connected to ${target}.`, logPath: '', host: target };
  }

  isConnected(target: string): boolean {
    return this.machines.get(target)?.connection !== undefined;
  }

  /** Connect, or reuse the connection a window or the picker already made. */
  connect(target: string): Promise<RemoteConnectView> {
    const machine = this.machineOf(target);
    if (machine.connection) return Promise.resolve(this.view(target, machine.connection));
    if (machine.pending) return machine.pending;
    return this.pending(machine, this.connectOnce(target, machine, () => this.deps.connect(target, () => {})));
  }

  /**
   * The Install or Update button (#374): runs the offer the last connect made,
   * after the person confirmed in the page. The page names only the machine,
   * never a command, and nothing runs on a machine that offered none.
   */
  install(target: string, onOutput: (line: string) => void): Promise<RemoteConnectView> {
    const machine = this.machines.get(target);
    const offer = machine?.offer;
    if (!machine || machine.status.state !== 'failed' || offer === undefined) {
      return Promise.resolve({ ok: false, message: `Ordewell has nothing to install on ${target}.` });
    }
    if (machine.pending) return machine.pending;
    machine.offer = undefined;
    const attempt = async (): Promise<RemoteConnectResult> => {
      const done = await this.deps.install(target, offer, onOutput);
      return done.ok ? { ok: true, connection: done.connection } : { ok: false, step: done.step === 'install' ? 'ssh' : done.step, problem: done.problem };
    };
    return this.pending(machine, this.connectOnce(target, machine, attempt));
  }

  /** A remote window's Retry: connect again after a drop. */
  async retry(target: string): Promise<ActionResult> {
    const result = await this.connect(target);
    return result.ok ? { ok: true } : { ok: false, message: result.message };
  }

  /**
   * A remote window's Restart daemon: that machine's, over ssh, and only where
   * a restart is what would let this app drive it (ADR-0084 M10).
   */
  async restart(target: string): Promise<ActionResult> {
    const machine = this.machines.get(target);
    if (machine?.status.state !== 'failed' || !machine.status.restartable) {
      return { ok: false, message: 'Only a daemon of another version is restarted.' };
    }
    const result = await this.pending(machine, this.connectOnce(target, machine, () => this.deps.restart(target)));
    return result.ok ? { ok: true } : { ok: false, message: result.message };
  }

  /** Where a remote window's calls and sockets go; while it is down, each answers that it is. */
  proxy(target: string): HolderProxy {
    const machine = this.machines.get(target);
    if (machine?.proxy && machine.connection) return machine.proxy;
    const error = `Not connected to ${target}.`;
    return {
      call: async () => ({ ok: false, error }),
      stream: (_path, onEvent) => {
        queueMicrotask(() => onEvent({ kind: 'closed', code: 1006, reason: error }));
        return () => {};
      },
    };
  }

  listFolder(target: string, path: string): Promise<RemoteFolder> {
    const connection = this.machines.get(target)?.connection;
    if (!connection) return Promise.resolve({ ok: false, message: `Not connected to ${target}.` });
    return this.deps.listFolder(target, path, connection.os);
  }

  /** The connected Windows machine's sshd DefaultShell, which decides how a terminal's command there is worded. */
  defaultShell(target: string): string | undefined {
    return this.machines.get(target)?.connection?.defaultShell;
  }

  /** The machines open windows show: a machine a window used and none uses now is closed. */
  inUse(targets: Iterable<string>): void {
    const used = new Set(targets);
    for (const [target, machine] of this.machines) {
      if (used.has(target)) machine.held = true;
      else if (machine.held) this.disconnect(target, machine);
    }
  }

  /** The picker was closed without opening a folder on `target`. */
  release(target: string): void {
    const machine = this.machines.get(target);
    if (machine && !machine.held) this.disconnect(target, machine);
  }

  /** On quit: every forward ends; every remote daemon keeps running. */
  closeAll(): void {
    for (const [target, machine] of this.machines) this.disconnect(target, machine);
  }

  private machineOf(target: string): Machine {
    let machine = this.machines.get(target);
    if (!machine) {
      machine = { status: { state: 'connecting', port: 0, host: target }, held: false };
      this.machines.set(target, machine);
    }
    return machine;
  }

  /** One attempt at a machine at a time, which whoever asks meanwhile shares. */
  private pending(machine: Machine, attempt: Promise<RemoteConnectView>): Promise<RemoteConnectView> {
    const shared = attempt.finally(() => { machine.pending = undefined; });
    machine.pending = shared;
    return shared;
  }

  private async connectOnce(target: string, machine: Machine, attempt: () => Promise<RemoteConnectResult>): Promise<RemoteConnectView> {
    this.set(target, machine, { state: 'connecting', port: machine.status.port, host: target });
    let result: RemoteConnectResult;
    try {
      result = await attempt();
    } catch (error) {
      result = { ok: false, step: 'ssh', problem: { kind: 'ssh', message: error instanceof Error ? error.message : String(error) } };
    }
    // Let go while it connected: no window or quit can reach this machine again, so its forward ends here.
    if (this.machines.get(target) !== machine) {
      if (result.ok) result.connection.close();
      return { ok: false, message: `Disconnected from ${target}.` };
    }
    if (!result.ok) {
      const { message, command, restartable } = result.problem;
      this.set(target, machine, { state: 'failed', port: 0, message, logPath: '', host: target, ...(restartable ? { restartable } : {}) });
      machine.offer = result.problem.install;
      return { ok: false, message, ...(command !== undefined ? { command } : {}), ...(result.problem.install ? { install: result.problem.install } : {}) };
    }
    const connection = result.connection;
    machine.offer = undefined;
    machine.connection = connection;
    machine.proxy = this.deps.proxyOf(connection);
    void connection.closed.then((reason) => {
      if (machine.connection !== connection) return;
      machine.connection = undefined;
      machine.proxy = undefined;
      if (reason !== undefined) {
        this.set(target, machine, { state: 'failed', port: connection.remotePort, message: `Lost the connection to ${target}: ${reason}`, logPath: '', host: target });
      }
    });
    const { version, contract } = connection.identity;
    this.set(target, machine, {
      state: 'connected',
      port: connection.remotePort,
      owned: false,
      host: target,
      ...(connection.os === 'windows' ? { preview: true } : {}),
      daemon: { ...(version !== undefined ? { version } : {}), ...(contract !== undefined ? { contract } : {}) },
    });
    return this.view(target, connection);
  }

  private disconnect(target: string, machine: Machine): void {
    this.machines.delete(target);
    const connection = machine.connection;
    machine.connection = undefined;
    machine.proxy = undefined;
    connection?.close();
    this.set(target, machine, { state: 'failed', port: connection?.remotePort ?? 0, message: `Disconnected from ${target}.`, logPath: '', host: target });
  }

  private view(target: string, connection: RemoteDaemon): RemoteConnectView {
    return { ok: true, target, home: connection.home };
  }

  private set(target: string, machine: Machine, status: DaemonStatus): void {
    machine.status = status;
    for (const listener of this.listeners) listener(target, status);
  }
}
