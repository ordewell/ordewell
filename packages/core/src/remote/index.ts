/**
 * Remote control over SSH (ADR-0084): the hosts to offer, the system's ssh
 * behind a seam, the forward to a remote daemon, and the start, probe and
 * contract check that connect to it, with the pieces of the setup helper that
 * gets a machine ready for that. Node only, with no UI, so the desktop
 * app's main process and the CLI's `tui --ssh` share it.
 */
export { parseSshConfigHosts, readSshConfigHosts } from './sshConfig';
export type { SshConfigFiles, SshConfigHosts } from './sshConfig';
export { parseSshTarget, sshForwardArgs, sshRunArgs, sshTerminalArgs } from './sshArgs';
export type { ParsedTarget } from './sshArgs';
export { sshProblem, systemSsh } from './ssh';
export type { Ssh, SshForward, SshProblem, SshProblemKind, SshRun, SshRunOptions, SystemSshOptions } from './ssh';
export { readRemoteHolder, type RemoteHolder } from './holder';
export { ORDEWELL_SEARCH_DIRS, POSIX_INSTALL_COMMANDS, POSIX_SHELL, parseConnectOutput, parseFolderOutput, parseInstallOutput, parseStopOutput, shQuote } from './remoteShell';
export type {
  ConnectOutput, FolderOutput, InstallOutput, RemoteInstallAction, RemoteInstallOffer, RemoteLogin, RemoteOs, RemoteShell, StopOutput,
} from './remoteShell';
export { WINDOWS_INSTALL_COMMANDS, WINDOWS_SEARCH_DIRS, WINDOWS_SHELL, psQuote, remoteShellFor, remoteShellForPath } from './windowsShell';
export { isWindowsPath, onMachine, remoteBasename, remoteJoin, remoteParent } from './paths';
export {
  aliasTaken, appendSshHost, copyKeyCommand, findOnPath, findSshKey, hasSshAlias, isWindowsSshServer, keygenCommand, parseSetupInput, testSshAlias,
} from './setup';
export type { SetupCommand, SetupInput, SshHostAppend, SshHostEntry, SshKey } from './setup';
export { INSTALL_COMMAND, REMOTE_DAEMON_PORT, connectRemote, forwardToDaemon, freeLoopbackPort, listRemoteFolder, restartRemoteDaemon } from './connect';
export { installRemote } from './install';
export type { InstallStep, RemoteInstallDeps, RemoteInstallResult } from './install';
export type {
  ConnectStep, DaemonForward, ForwardDeps, RemoteConnectDeps, RemoteConnectResult, RemoteDaemon, RemoteFolder, RemoteProblem, RemoteProblemKind,
} from './connect';
// The relay's wire format (ADR-0088), pure, which phones reach a computer through.
export * from './relay';
// The end-to-end Noise layer inside the relay's DATA frames (ADR-0088).
export * from './noise';
// What travels inside that session: calls and streams of the daemon's own (ADR-0090).
export * from './channel';
export { IPHONE_APP_URL, REMOTE_ACCESS_REFUSAL, REMOTE_ACCESS_WORDS, lastSeenWords, remoteAccessWords } from './phoneWords';
export { SSH_OSES, folderWord, otherMachineGuide, remoteControlGuide, remoteGuideText, sshOsOf } from './controlGuide';
export type { GuideLine, GuideSection, RemoteGuideInput, SshOs } from './controlGuide';
