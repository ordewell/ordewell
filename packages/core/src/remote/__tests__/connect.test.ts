import { describe, expect, it } from 'vitest';
import type { DaemonProbe } from '../../utils/daemonProcess';
import { connectRemote, forwardToDaemon, listRemoteFolder, REMOTE_DAEMON_PORT, restartRemoteDaemon, type ConnectStep, type RemoteConnectDeps } from '../connect';
import type { Ssh, SshForward, SshRun } from '../ssh';
import { WINDOWS_SHELL } from '../windowsShell';

const READY = 'ordewell-remote home /home/me\nordewell-remote version 0.15.11\nordewell-remote token tok\n';

interface FakeSsh extends Ssh {
  scripts: string[];
  commands: Array<readonly string[] | undefined>;
  forwards: Array<{ target: string; localPort: number; remotePort: number; closed: boolean; end(run?: Partial<SshRun>): void }>;
}

function fakeSsh(answer: Partial<SshRun> | ((script: string, command?: readonly string[]) => Partial<SshRun>), forwardDies?: Partial<SshRun>): FakeSsh {
  const scripts: string[] = [];
  const commands: FakeSsh['commands'] = [];
  const forwards: FakeSsh['forwards'] = [];
  return {
    scripts,
    commands,
    forwards,
    run: async (_target, script, options) => {
      scripts.push(script);
      commands.push(options?.command);
      const run = typeof answer === 'function' ? answer(script, options?.command) : answer;
      return { code: 0, stdout: '', stderr: '', ...run };
    },
    forward: (target, localPort, remotePort): SshForward => {
      let end: (run: SshRun) => void = () => {};
      const exited = new Promise<SshRun>((resolve) => { end = resolve; });
      const record = {
        target, localPort, remotePort, closed: false,
        end: (run: Partial<SshRun> = {}) => end({ code: 0, stdout: '', stderr: '', ...run }),
      };
      forwards.push(record);
      if (forwardDies) record.end({ code: 255, ...forwardDies });
      return { exited, close: () => { record.closed = true; record.end(); } };
    },
  };
}

function deps(ssh: Ssh, probe: DaemonProbe | (() => DaemonProbe), extra: Partial<RemoteConnectDeps> = {}): RemoteConnectDeps {
  return {
    ssh,
    contract: 5,
    appVersion: '0.15.11',
    freePort: async () => 50123,
    probe: async () => (typeof probe === 'function' ? probe() : probe),
    pollMs: 1,
    forwardTimeoutMs: 200,
    ...extra,
  };
}

const daemon = (contract: number | undefined, version = '0.15.11'): DaemonProbe => ({
  kind: 'daemon', identity: { pid: 9, version, ...(contract !== undefined ? { contract } : {}) },
});

describe('connectRemote', () => {
  it('starts the shared daemon there, forwards to it and checks its contract, step by step', async () => {
    const ssh = fakeSsh({ stdout: READY });
    const steps: ConnectStep[] = [];
    const result = await connectRemote('me@devbox', deps(ssh, daemon(5), { onStep: (step) => steps.push(step) }));
    expect(steps).toEqual(['ssh', 'forward', 'contract']);
    expect(ssh.scripts[0]).toContain(`web --daemon --port ${REMOTE_DAEMON_PORT}`);
    expect(ssh.forwards[0]).toMatchObject({ target: 'me@devbox', localPort: 50123, remotePort: REMOTE_DAEMON_PORT });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.connection).toMatchObject({
      target: 'me@devbox', localPort: 50123, remotePort: REMOTE_DAEMON_PORT, token: 'tok', home: '/home/me',
      identity: { pid: 9, version: '0.15.11', contract: 5 },
    });
  });

  it('closing the connection ends the forward, and nothing is run to stop the remote daemon', async () => {
    const ssh = fakeSsh({ stdout: READY });
    const result = await connectRemote('devbox', deps(ssh, daemon(5)));
    if (!result.ok) throw new Error(result.problem.message);
    result.connection.close();
    await result.connection.closed;
    expect(ssh.forwards[0].closed).toBe(true);
    expect(ssh.scripts).toHaveLength(1);
  });

  it('tells its owner when the forward drops by itself', async () => {
    const ssh = fakeSsh({ stdout: READY });
    const result = await connectRemote('devbox', deps(ssh, daemon(5)));
    if (!result.ok) throw new Error(result.problem.message);
    ssh.forwards[0].end({ code: 255, stderr: 'Connection to devbox closed by remote host.' });
    expect(await result.connection.closed).toContain('Connection to devbox closed');
  });

  it('says plainly when ssh would prompt, and points at a terminal', async () => {
    const result = await connectRemote('devbox', deps(fakeSsh({ code: 255, stderr: 'Permission denied (publickey,password).' }), daemon(5)));
    expect(result).toEqual({
      ok: false,
      step: 'ssh',
      problem: expect.objectContaining({ kind: 'prompt', command: 'ssh devbox' }),
    });
  });

  it('says Ordewell is not installed there, with the install command', async () => {
    const result = await connectRemote('devbox', deps(fakeSsh({ stdout: 'ordewell-remote home /home/me\nordewell-remote missing\n' }), daemon(5)));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problem).toEqual({
      kind: 'not-installed',
      message: 'Ordewell is not installed on devbox. Install it there, then connect again.',
      command: 'curl -fsSL https://ordewell.ai/install.sh | sh',
      install: { action: 'install', os: 'posix' },
    });
  });

  it('passes on why the remote daemon did not start', async () => {
    const ssh = fakeSsh({ stdout: 'ordewell-remote home /h\nordewell-remote version 0.15.11\nordewell-remote daemon-failed\nordewell-remote log Server did not respond within 15s.\n' });
    const result = await connectRemote('devbox', deps(ssh, daemon(5)));
    expect(!result.ok && result.problem).toEqual({
      kind: 'daemon-failed',
      message: 'Ordewell on devbox could not start its daemon: Server did not respond within 15s.',
    });
  });

  it('is an ssh failure when nothing the script prints came back', async () => {
    const result = await connectRemote('devbox', deps(fakeSsh({ code: 127, stderr: 'sh: not found' }), daemon(5)));
    expect(!result.ok && result.problem.kind).toBe('ssh');
  });

  it('on an older remote, drives nothing and shows the update command; the forward is closed', async () => {
    const ssh = fakeSsh({ stdout: READY.replace('0.15.11', '0.14.0') });
    const result = await connectRemote('devbox', deps(ssh, daemon(4, '0.14.0')));
    expect(!result.ok && result.problem).toEqual({
      kind: 'mismatch',
      message: 'devbox runs Ordewell 0.14.0, which this app (0.15.11) cannot drive. Update Ordewell there, then connect again.',
      command: 'ordewell update',
      install: { action: 'update', os: 'posix' },
    });
    expect(ssh.forwards[0].closed).toBe(true);
  });

  it('when Ordewell there is updated but its old daemon still runs, says to stop that daemon', async () => {
    const result = await connectRemote('devbox', deps(fakeSsh({ stdout: READY }), daemon(4, '0.14.0')));
    expect(!result.ok && result.problem).toEqual({
      kind: 'mismatch',
      message: 'The daemon on devbox still runs Ordewell 0.14.0, which this app (0.15.11) cannot drive. Once no run is live there, stop it, then connect again.',
      command: 'ordewell stop --server',
      restartable: true,
    });
  });

  it('on a newer remote, says this app is the one to update and names both versions', async () => {
    const result = await connectRemote('devbox', deps(fakeSsh({ stdout: READY.replace('0.15.11', '0.17.0') }), daemon(6, '0.17.0')));
    expect(!result.ok && result.problem).toEqual({
      kind: 'mismatch',
      message: 'devbox runs Ordewell 0.17.0, which is newer than this app (0.15.11). Update this app, then connect again.',
    });
  });

  it('names the client that is connecting, with the command that updates it', async () => {
    const result = await connectRemote('devbox', deps(
      fakeSsh({ stdout: READY.replace('0.15.11', '0.17.0') }),
      daemon(6, '0.17.0'),
      { client: { name: 'this Ordewell', updateCommand: 'ordewell update' } },
    ));
    expect(!result.ok && result.problem).toEqual({
      kind: 'mismatch',
      message: 'devbox runs Ordewell 0.17.0, which is newer than this Ordewell (0.15.11). Update this Ordewell, then connect again.',
      command: 'ordewell update',
    });
  });

  it('waits for the forward to answer, and says why when ssh could not open it', async () => {
    const result = await connectRemote('devbox', deps(fakeSsh({ stdout: READY }, { stderr: 'bind [127.0.0.1]:50123: Address already in use\nCould not request local forwarding.' }), { kind: 'unreachable' }));
    expect(!result.ok && result).toMatchObject({ step: 'forward', problem: { kind: 'forward-failed' } });
    expect(!result.ok && result.problem.message).toContain('Could not request local forwarding.');
  });

  it('gives up on a forward that never answers, and closes it', async () => {
    const ssh = fakeSsh({ stdout: READY });
    const result = await connectRemote('devbox', deps(ssh, { kind: 'unreachable' }));
    expect(!result.ok && result.problem.kind).toBe('forward-failed');
    expect(ssh.forwards[0].closed).toBe(true);
  });

  it('retries the probe while the forward comes up', async () => {
    const answers: DaemonProbe[] = [{ kind: 'unreachable' }, { kind: 'unverifiable' }, daemon(5)];
    const result = await connectRemote('devbox', deps(fakeSsh({ stdout: READY }), () => answers.shift() ?? daemon(5)));
    expect(result.ok).toBe(true);
  });

  it('names a refused token and a port something else holds', async () => {
    const refused = await connectRemote('devbox', deps(fakeSsh({ stdout: READY }), { kind: 'unauthorized', tokenPresented: true }));
    expect(!refused.ok && refused.problem.kind).toBe('unauthorized');
    const stranger = await connectRemote('devbox', deps(fakeSsh({ stdout: READY }), { kind: 'unverifiable' }));
    expect(!stranger.ok && stranger.problem.kind).toBe('forward-failed');
  });

  it('refuses a target that is not a host before running anything', async () => {
    const ssh = fakeSsh({ stdout: READY });
    const result = await connectRemote('-oProxyCommand=x', deps(ssh, daemon(5)));
    expect(!result.ok && result.problem.kind).toBe('target');
    expect(ssh.scripts).toEqual([]);
  });
});

describe('restartRemoteDaemon', () => {
  const STOPPED = 'ordewell-remote home /home/me\nordewell-remote stopped\n';
  const isStop = (script: string): boolean => script.includes('stop --server');
  const old = (live: boolean | undefined): DaemonProbe => ({
    kind: 'daemon', identity: { pid: 4711, version: '0.14.0', contract: 4, ...(live !== undefined ? { live } : {}) },
  });

  it('stops the remote\'s idle daemon by its own process id, then connects to the new one', async () => {
    const ssh = fakeSsh((script) => ({ stdout: isStop(script) ? STOPPED : READY }));
    const answers = [old(false), daemon(5)];
    const result = await restartRemoteDaemon('devbox', deps(ssh, () => answers.shift() ?? daemon(5)));
    expect(result.ok).toBe(true);
    expect(ssh.scripts).toHaveLength(3);
    expect(ssh.scripts[1]).toContain(`stop --server --port ${REMOTE_DAEMON_PORT}`);
    expect(ssh.scripts[1]).toContain('kill -0 4711');
    expect(ssh.scripts[2]).toContain(`web --daemon --port ${REMOTE_DAEMON_PORT}`);
    // The forward that looked at the old daemon is gone; the new one stays open.
    expect(ssh.forwards.map((forward) => forward.closed)).toEqual([true, false]);
  });

  it.each([
    [true, 'Work is under way on devbox (a run or a planner turn), so its daemon was left running.'],
    [undefined, 'The daemon on devbox cannot say whether work is under way there, so it was left running.'],
  ])('stops nothing when its daemon says live is %s', async (live, message) => {
    const ssh = fakeSsh({ stdout: READY });
    const result = await restartRemoteDaemon('devbox', deps(ssh, old(live)));
    expect(!result.ok && result.problem).toMatchObject({ kind: 'daemon-failed', message, restartable: true });
    expect(ssh.scripts.some(isStop)).toBe(false);
    expect(ssh.forwards.every((forward) => forward.closed)).toBe(true);
  });

  it('passes on why the daemon there could not be stopped', async () => {
    const ssh = fakeSsh((script) => ({
      stdout: isStop(script) ? 'ordewell-remote home /h\nordewell-remote stop-failed\nordewell-remote log No server PID file found for port 3742.\n' : READY,
    }));
    const result = await restartRemoteDaemon('devbox', deps(ssh, old(false)));
    expect(!result.ok && result.problem.message).toBe('Could not stop the daemon on devbox: No server PID file found for port 3742.');
    expect(ssh.scripts).toHaveLength(2);
  });

  it('says when the daemon was asked to stop and is still running', async () => {
    const ssh = fakeSsh((script) => ({ stdout: isStop(script) ? 'ordewell-remote home /h\nordewell-remote still-running\n' : READY }));
    const result = await restartRemoteDaemon('devbox', deps(ssh, old(false)));
    expect(!result.ok && result.problem.message).toBe('The daemon on devbox was asked to stop and is still running.');
  });

  it('stops nothing when the daemon there is one this app can drive by now', async () => {
    const ssh = fakeSsh({ stdout: READY });
    const result = await restartRemoteDaemon('devbox', deps(ssh, daemon(5)));
    expect(result.ok).toBe(true);
    expect(ssh.scripts.some(isStop)).toBe(false);
    expect(ssh.forwards.map((forward) => forward.closed)).toEqual([false]);
  });

  it('stops nothing where a restart would start the same version again', async () => {
    const ssh = fakeSsh({ stdout: READY.replace('0.15.11', '0.14.0') });
    const result = await restartRemoteDaemon('devbox', deps(ssh, old(false)));
    expect(!result.ok && result.problem).toMatchObject({ kind: 'mismatch', command: 'ordewell update' });
    expect(ssh.scripts.some(isStop)).toBe(false);
    expect(ssh.forwards[0].closed).toBe(true);
  });

  it('answers with the connect problem when the machine cannot be reached', async () => {
    const result = await restartRemoteDaemon('devbox', deps(fakeSsh({ code: 255, stderr: 'Connection refused' }), old(false)));
    expect(!result.ok && result.problem.kind).toBe('unreachable');
  });
});

describe('listRemoteFolder', () => {
  it('lists a folder\'s folders', async () => {
    const ssh = fakeSsh({ stdout: 'ordewell-remote folder /home/me/code\nordewell-remote entry app\nordewell-remote repo app\nordewell-remote entry docs\n' });
    expect(await listRemoteFolder(ssh, 'devbox', '~/code')).toEqual({ ok: true, path: '/home/me/code', folders: ['app', 'docs'], repos: ['app'] });
    expect(ssh.scripts[0]).toContain(`cd -- "$HOME"/'code'`);
  });

  it('says when it is not there', async () => {
    const result = await listRemoteFolder(fakeSsh({ stdout: 'ordewell-remote missing\n' }), 'devbox', '/nope');
    expect(result).toEqual({ ok: false, message: 'There is no folder /nope on devbox.' });
  });

  it('words an ssh failure as connecting does', async () => {
    const result = await listRemoteFolder(fakeSsh({ code: 255, stderr: 'Connection refused' }), 'devbox', '/x');
    expect(!result.ok && result.message).toContain('did not answer');
  });
});

describe('a Windows machine', () => {
  const NO_SH: Partial<SshRun> = { code: 1, stderr: "'sh' is not recognized as an internal or external command,\r\noperable program or batch file." };
  const READY_WINDOWS = 'ordewell-remote home C:\\Users\\me\nordewell-remote version 0.15.11\nordewell-remote token tok\n';
  const windows = (onPosix: Partial<SshRun>, onWindows: (script: string) => Partial<SshRun> = () => ({ stdout: READY_WINDOWS })) =>
    fakeSsh((script, command) => (command?.[0] === 'powershell' ? onWindows(script) : onPosix));

  it.each([
    ['whose shell has no sh', NO_SH],
    ['whose PowerShell has no sh', { code: 1, stderr: "sh : The term 'sh' is not recognized as the name of a cmdlet" }],
    ['whose sh is Git\'s', { code: 0, stdout: 'ordewell-remote windows\n' }],
  ])('one %s is connected to with PowerShell', async (_name, onPosix) => {
    const ssh = windows(onPosix);
    const result = await connectRemote('winbox', deps(ssh, daemon(5)));
    if (!result.ok) throw new Error(result.problem.message);
    expect(result.connection).toMatchObject({ os: 'windows', home: 'C:\\Users\\me', token: 'tok' });
    expect(ssh.commands.map((command) => command?.[0])).toEqual(['sh', 'powershell']);
    expect(ssh.scripts[1]).toContain(`web --daemon --port ${REMOTE_DAEMON_PORT}`);
  });

  it('keeps the default shell sshd there runs a terminal\'s command with', async () => {
    const ssh = windows(NO_SH, () => ({ stdout: `${READY_WINDOWS}ordewell-remote shell C:\\Program Files\\Git\\bin\\bash.exe\n` }));
    const result = await connectRemote('winbox', deps(ssh, daemon(5)));
    expect(result.ok && result.connection.defaultShell).toBe('C:\\Program Files\\Git\\bin\\bash.exe');
    const unnamed = await connectRemote('winbox', deps(windows(NO_SH), daemon(5)));
    expect(unnamed.ok && unnamed.connection).not.toHaveProperty('defaultShell');
  });

  it('is not looked for where sh answers', async () => {
    const ssh = fakeSsh({ stdout: READY });
    const result = await connectRemote('devbox', deps(ssh, daemon(5)));
    expect(result.ok && result.connection.os).toBe('posix');
    expect(ssh.commands).toEqual([['sh', '-s']]);
  });

  it('is not looked for when ssh itself failed', async () => {
    for (const failed of [{ code: 255, stderr: 'Permission denied (publickey).' }, { code: null, timedOut: true }]) {
      const ssh = fakeSsh(failed);
      expect((await connectRemote('devbox', deps(ssh, daemon(5)))).ok).toBe(false);
      expect(ssh.scripts).toHaveLength(1);
    }
  });

  it('is not claimed when PowerShell answers nothing either: the first failure is told', async () => {
    const ssh = windows({ code: 127, stderr: 'sh: not found' }, () => ({ code: 127, stderr: 'powershell: not found' }));
    const result = await connectRemote('devbox', deps(ssh, daemon(5)));
    expect(!result.ok && result.problem).toMatchObject({ kind: 'ssh', message: 'ssh could not connect to devbox: sh: not found.' });
  });

  it('without Ordewell, gets the npm command that installs it there', async () => {
    const ssh = windows(NO_SH, () => ({ stdout: 'ordewell-remote home C:\\Users\\me\nordewell-remote missing\n' }));
    const result = await connectRemote('winbox', deps(ssh, daemon(5)));
    expect(!result.ok && result.problem).toEqual({
      kind: 'not-installed',
      message: 'Ordewell is not installed on winbox. Install it there, then connect again.',
      command: 'npm install -g ordewell',
      install: { action: 'install', os: 'windows' },
    });
  });

  it('has its idle old daemon restarted with PowerShell', async () => {
    const ssh = windows(NO_SH, (script) => ({
      stdout: script.includes('stop --server') ? 'ordewell-remote home C:\\Users\\me\nordewell-remote stopped\n' : READY_WINDOWS,
    }));
    const answers: DaemonProbe[] = [{ kind: 'daemon', identity: { pid: 4711, version: '0.14.0', contract: 4, live: false } }];
    const result = await restartRemoteDaemon('winbox', deps(ssh, () => answers.shift() ?? daemon(5)));
    expect(result.ok).toBe(true);
    const stop = ssh.scripts.findIndex((script) => script.includes('stop --server'));
    expect(ssh.commands[stop]?.[0]).toBe('powershell');
    expect(ssh.scripts[stop]).toContain('Get-Process -Id 4711');
  });

  it('has its folders listed with PowerShell', async () => {
    const ssh = fakeSsh({ stdout: 'ordewell-remote folder C:\\code\nordewell-remote entry app\n' });
    expect(await listRemoteFolder(ssh, 'winbox', 'C:\\code', WINDOWS_SHELL)).toEqual({ ok: true, path: 'C:\\code', folders: ['app'], repos: [] });
    expect(ssh.commands[0]?.[0]).toBe('powershell');
    expect(ssh.scripts[0]).toContain("$path = 'C:\\code'");
  });
});

describe('forwardToDaemon', () => {
  it('forwards to the port named and says who answers there, with the token given', async () => {
    const ssh = fakeSsh({});
    const asked: unknown[] = [];
    const forward = await forwardToDaemon('devbox', 49213, 'tui-token', {
      ssh,
      freePort: async () => 50123,
      probe: async (...args) => { asked.push(args); return daemon(5); },
    });
    expect(ssh.forwards).toMatchObject([{ target: 'devbox', localPort: 50123, remotePort: 49213, closed: false }]);
    expect(asked).toEqual([[50123, 49213, 'tui-token']]);
    expect(forward).toMatchObject({ localPort: 50123, found: daemon(5) });
    expect(forward.failed).toBeUndefined();
    expect(forward.alive()).toBe(true);
    forward.close();
    expect(await forward.closed).toBeUndefined();
    expect(forward.alive()).toBe(false);
    expect(ssh.scripts).toEqual([]);
  });

  it('gives up on a forward nothing answers through, and keeps what it last found', async () => {
    const ssh = fakeSsh({});
    const forward = await forwardToDaemon('devbox', 49213, 't', {
      ssh, freePort: async () => 50123, probe: async () => ({ kind: 'unreachable' }), pollMs: 1, forwardTimeoutMs: 20,
    });
    expect(forward.found).toEqual({ kind: 'unreachable' });
    expect(forward.failed).toBeUndefined();
    forward.close();
  });

  it('says why ssh ended when it could not forward at all', async () => {
    const ssh = fakeSsh({}, { stderr: 'bind [127.0.0.1]:50123: Address already in use' });
    const forward = await forwardToDaemon('devbox', 49213, 't', { ssh, freePort: async () => 50123, probe: async () => ({ kind: 'unreachable' }), pollMs: 1 });
    expect(forward.failed).toContain('Address already in use');
    expect(forward.alive()).toBe(false);
  });
});
