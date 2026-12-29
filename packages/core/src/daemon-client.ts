/**
 * Node entry point for a client of the local daemon that is not itself a
 * host: the desktop app's main process (ADR-0063 H1). It reaches the daemon's
 * files and handshake without loading the main barrel, which brings the
 * planner, the runners and every AI service with it.
 */
export {
  DEFAULT_DAEMON_PORT,
  DAEMON_CONTRACT,
  DAEMON_CALL_TIMEOUT_MS,
  daemonPidFilePath,
  legacyDaemonPidFilePath,
  daemonLogPath,
  readPidFile,
  resolveDaemonPort,
  isConnectionRefused,
  daemonHttpGet,
  isDaemonRunning,
  probeDaemon,
  probeForwardedDaemon,
  stopDaemonAt,
} from './utils/daemonProcess';
export type { DaemonHttpResponse, DaemonIdentity, DaemonProbe, DaemonStopOutcome } from './utils/daemonProcess';
export { describeLostCall, isDroppedConnection, lostKindOf, ownConnection, type LostKind } from './utils/daemonCall';
// The terminal host's word link makes a temp directory of its own.
export { scratchDir } from './utils/privateTempDir';
export {
  daemonTokenPath,
  readDaemonToken,
  bearerHeaderValue,
  tokenSubprotocols,
  DAEMON_SUBPROTOCOL,
} from './utils/daemonToken';
export { thisMachine } from './utils/machine';
export { ACTIVE_EVERY_MS, activityTeller } from './utils/activityTeller';
export { machineHeaders, type MachineIdentity } from './models/Machine';
export { augmentedPath, withPath } from './utils/shellPath';
export { globalDataDir } from './utils/globalDataDir';
export { ensureSealKey } from './utils/sessionSeal';
export { compareVersions } from './utils/version';
export { readLiveHolder, LEASE_STALE_MS } from './utils/leaseRecord';
export type { LeaseHostKind, SessionLeaseRecord, LiveHolderProbes } from './utils/leaseRecord';
export * from './remote';
