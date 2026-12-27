import { uiText } from '@ordewell/core/plan-utils';
import type { DaemonStatus } from '../shared/bridge';

export type Action = 'retry' | 'start' | 'restart';

export interface Card {
  tone: 'info' | 'warning' | 'error';
  title: string;
  body: string;
  actions: Array<{ action: Action; label: string }>;
}

function versionOf(view: { version?: string; contract?: number }): string {
  const parts = [view.version ? `v${view.version}` : uiText('an unknown version'), view.contract !== undefined ? `contract ${view.contract}` : uiText('no contract')];
  return parts.join(', ');
}

/** What each state tells the user and lets them do (design W15), or nothing when all is well. */
export function cardFor(status: DaemonStatus): Card | undefined {
  // A remote window's daemon runs on its machine: Reconnect starts it there over
  // ssh, and Restart is that machine's too (ADR-0084 M4, M10).
  if (status.state === 'failed' && status.host !== undefined) {
    return {
      tone: 'error',
      title: `Not connected to ${status.host}`,
      body: uiText('{message} Runs there keep going.', { message: status.message }),
      actions: [
        ...(status.restartable ? [{ action: 'restart' as const, label: uiText('Restart daemon') }] : []),
        { action: 'retry', label: uiText('Reconnect') },
      ],
    };
  }
  switch (status.state) {
    case 'connecting':
    case 'connected':
      return undefined;
    case 'reconnecting':
      return {
        tone: 'warning',
        title: uiText('Reconnecting to the daemon…'),
        body: uiText('Nothing answers on 127.0.0.1:{port} (attempt {attempt}).', { port: status.port, attempt: status.attempt }),
        actions: [{ action: 'retry', label: uiText('Retry now') }, ...(status.canStart ? [{ action: 'start' as const, label: uiText('Start a daemon') }] : [])],
      };
    case 'mismatch':
      return {
        tone: 'warning',
        title: uiText('The running daemon is another version'),
        body: uiText('The daemon on :{port} is {versionOf}; this app speaks {versionOf2}. Restart it with the bundled one; a daemon with a live run is left alone.', { port: status.port, versionOf: versionOf(status.daemon), versionOf2: versionOf(status.app) }),
        actions: [{ action: 'restart', label: uiText('Restart daemon') }, { action: 'retry', label: uiText('Retry') }],
      };
    case 'unauthorized':
      return {
        tone: 'error',
        title: uiText('Could not authenticate with the daemon'),
        body: status.tokenPresented
          ? uiText('The daemon on :{port} rejected the saved connection token. Retry to read its current token and reconnect.', { port: status.port })
          : uiText('The connection token for the daemon on :{port} is not available. Retry once it has finished starting.', { port: status.port }),
        actions: [{ action: 'retry', label: uiText('Retry') }],
      };
    case 'port-taken':
      return {
        tone: 'error',
        title: uiText('Port {port} is taken', { port: status.port }),
        body: uiText('Something that is not an Ordewell daemon holds 127.0.0.1:{port}. Free the port, or set ORDEWELL_PORT to another one and relaunch.', { port: status.port }),
        actions: [{ action: 'retry', label: uiText('Retry') }],
      };
    case 'failed':
      return {
        tone: 'error',
        title: uiText('The daemon could not start'),
        body: uiText('{message} The log is at {logPath}.', { message: status.message, logPath: status.logPath }),
        actions: [{ action: 'start', label: uiText('Start a daemon') }, { action: 'retry', label: uiText('Retry') }],
      };
  }
}

const named = (daemon: { version?: string }): string => (daemon.version ? `Daemon v${daemon.version}` : 'Daemon');

/**
 * The connection in a few words, for the bar at the foot of a window: the
 * daemon's version and port while all is well, otherwise what needs the user.
 * Who started it goes in daemonDetail, so the row stays one short line.
 */
export function daemonLabel(status: DaemonStatus): string {
  if (status.state === 'connecting' && status.host !== undefined) return uiText('Connecting to {host}…', { host: status.host });
  if (status.state === 'connected' && status.host !== undefined) return `${named(status.daemon)} · On ${status.host}${status.preview ? ' (preview)' : ''}`;
  if (status.state === 'failed' && status.host !== undefined) return `Not connected to ${status.host}`;
  switch (status.state) {
    case 'connecting': return status.starting ? uiText('Starting the daemon on :{port}…', { port: status.port }) : uiText('Connecting to :{port}…', { port: status.port });
    case 'connected': return `${named(status.daemon)} · :${status.port}`;
    case 'reconnecting': return uiText('Reconnecting to :{port}…', { port: status.port });
    case 'mismatch': return `Version mismatch on :${status.port}`;
    case 'unauthorized': return `Unauthorized on :${status.port}`;
    case 'port-taken': return uiText('Port {port} taken', { port: status.port });
    case 'failed': return uiText('Daemon failed');
  }
}

/** The connection in a sentence, for the daemon item's detail. */
export function daemonDetail(status: DaemonStatus): string {
  switch (status.state) {
    case 'connected':
      if (status.host !== undefined) return uiText('{named} on {host}, port {port}, reached over ssh', { named: named(status.daemon), host: status.host, port: status.port });
      return `${named(status.daemon)} on 127.0.0.1:${status.port}, ${status.owned ? 'started by this app' : 'attached: started outside this app'}`;
    case 'mismatch':
      return `The daemon on :${status.port} is ${versionOf(status.daemon)}; this app speaks ${versionOf(status.app)}`;
    default:
      return cardFor(status)?.body ?? daemonLabel(status);
  }
}
