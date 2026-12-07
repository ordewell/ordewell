import { describe, expect, it } from 'vitest';
import type { DaemonProbe } from '../../utils/daemonProcess';
import { connectRemote, listRemoteFolder, REMOTE_DAEMON_PORT, type ConnectStep, type RemoteConnectDeps } from '../connect';
import type { Ssh, SshForward, SshRun } from '../ssh';

const READY = 'ordewell-remote home /home/me\nordewell-remote version 0.15.11\nordewell-remote token tok\n';

interface FakeSsh extends Ssh {
  scripts: string[];
  forwards: Array<{ target: string; localPort: number; remotePort: number; closed: boolean; end(run?: Partial<SshRun>): void }>;
}

function fakeSsh(answer: Partial<SshRun> | ((script: string) => Partial<SshRun>), forwardDies?: Partial<SshRun>): FakeSsh {
  const scripts: string[] = [];
  const forwards: FakeSsh['forwards'] = [];
  return {
    scripts,
    forwards,
    run: async (_target, script) => {
      scripts.push(script);
      const run = typeof answer === 'function' ? answer(script) : answer;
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
    });
    expect(ssh.forwards[0].closed).toBe(true);
  });

  it('when Ordewell there is updated but its old daemon still runs, says to stop that daemon', async () => {
    const result = await connectRemote('devbox', deps(fakeSsh({ stdout: READY }), daemon(4, '0.14.0')));
    expect(!result.ok && result.problem).toEqual({
      kind: 'mismatch',
      message: 'The daemon on devbox still runs Ordewell 0.14.0, which this app (0.15.11) cannot drive. Once no run is live there, stop it, then connect again.',
      command: 'ordewell stop --server',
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

describe('listRemoteFolder', () => {
  it('lists a folder\'s folders', async () => {
    const ssh = fakeSsh({ stdout: 'ordewell-remote folder /home/me/code\nordewell-remote entry app\n' });
    expect(await listRemoteFolder(ssh, 'devbox', '~/code')).toEqual({ ok: true, path: '/home/me/code', folders: ['app'] });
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
