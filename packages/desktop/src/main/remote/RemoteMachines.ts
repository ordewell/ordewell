import type { ConnectStep, RemoteConnectResult, RemoteDaemon, RemoteFolder } from '@ordewell/core/daemon-client';
import type { ActionResult, DaemonStatus, RemoteConnectView } from '../../shared/bridge';
import type { HolderProxy } from '../daemon/holders';

export interface RemoteMachinesDeps {
  /** `connectRemote` over the system's ssh (core's remote module). */
  connect(target: string, onStep: (step: ConnectStep) => void): Promise<RemoteConnectResult>;
  listFolder(target: string, path: string): Promise<RemoteFolder>;
  /** A proxy through the forward, naming the remote port in `Host` and presenting the remote token. */
  proxyOf(connection: RemoteDaemon): HolderProxy;
}

interface Machine {
  connection?: RemoteDaemon;
  proxy?: HolderProxy;
  status: DaemonStatus;
  pending?: Promise<RemoteConnectView>;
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
    const pending = this.connectOnce(target, machine).finally(() => { machine.pending = undefined; });
    machine.pending = pending;
    return pending;
  }

  /** A remote window's Retry: connect again after a drop. */
  async retry(target: string): Promise<ActionResult> {
    const result = await this.connect(target);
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
    if (!this.isConnected(target)) return Promise.resolve({ ok: false, message: `Not connected to ${target}.` });
    return this.deps.listFolder(target, path);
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

  private async connectOnce(target: string, machine: Machine): Promise<RemoteConnectView> {
    this.set(target, machine, { state: 'connecting', port: machine.status.port, host: target });
    let result: RemoteConnectResult;
    try {
      result = await this.deps.connect(target, () => {});
    } catch (error) {
      result = { ok: false, step: 'ssh', problem: { kind: 'ssh', message: error instanceof Error ? error.message : String(error) } };
    }
    if (!result.ok) {
      const { message, command } = result.problem;
      this.set(target, machine, { state: 'failed', port: 0, message, logPath: '', host: target });
      return { ok: false, message, ...(command !== undefined ? { command } : {}) };
    }
    const connection = result.connection;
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
