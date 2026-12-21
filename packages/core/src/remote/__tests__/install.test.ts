import { describe, expect, it } from 'vitest';
import type { DaemonProbe } from '../../utils/daemonProcess';
import { connectRemote, type RemoteConnectDeps } from '../connect';
import { installRemote, type RemoteInstallDeps } from '../install';
import type { Ssh, SshForward, SshRun, SshRunOptions } from '../ssh';

const READY = 'ordewell-remote home /home/me\nordewell-remote version 0.18.0\nordewell-remote token tok\n';
const MISSING = 'ordewell-remote home /home/me\nordewell-remote missing\n';

interface FakeSsh extends Ssh {
  targets: string[];
  scripts: string[];
}

type Answer = (script: string, options: SshRunOptions | undefined) => Partial<SshRun>;

/** A stand-in for ssh, as connect.test.ts's: the install script's answer comes back in pieces, as a stream does. */
function fakeSsh(answer: Answer): FakeSsh {
  const targets: string[] = [];
  const scripts: string[] = [];
  return {
    targets,
    scripts,
    run: async (target, script, options) => {
      targets.push(target);
      scripts.push(script);
      const run = { code: 0, stdout: '', stderr: '', ...answer(script, options) };
      // Split mid-line, so only a reader that joins lines reads them whole.
      for (let at = 0; at < run.stdout.length; at += 7) options?.onOutput?.(run.stdout.slice(at, at + 7));
      return run;
    },
    forward: (): SshForward => ({ exited: new Promise<SshRun>(() => {}), close: () => {} }),
  };
}

const daemon = (contract: number, version = '0.18.0'): DaemonProbe => ({ kind: 'daemon', identity: { pid: 9, version, contract } });

function deps(ssh: Ssh, probe: DaemonProbe, extra: Partial<RemoteInstallDeps> = {}): RemoteInstallDeps {
  return {
    ssh,
    contract: 5,
    appVersion: '0.18.0',
    freePort: async () => 50123,
    probe: async () => probe,
    pollMs: 1,
    forwardTimeoutMs: 200,
    ...extra,
  };
}

const isConnect = (script: string): boolean => script.includes('web --daemon');

describe('installRemote', () => {
  it('runs the very install command connect showed, streams what it says, then connects', async () => {
    let installed = false;
    const ssh = fakeSsh((script) => {
      if (isConnect(script)) return { stdout: installed ? READY : MISSING };
      installed = true;
      return { stdout: 'ordewell-remote home /home/me\nInstalling ordewell 0.18.0 into ~/.local/bin\nDone.\nordewell-remote status 0\nordewell-remote version 0.18.0\n' };
    });
    const first = await connectRemote('me@devbox', deps(ssh, daemon(5)) as RemoteConnectDeps);
    if (first.ok) throw new Error('expected no Ordewell there');
    expect(first.problem.install).toEqual({ action: 'install', os: 'posix' });

    const said: string[] = [];
    const result = await installRemote('me@devbox', first.problem.install!, deps(ssh, daemon(5), { onOutput: (line) => said.push(line) }));
    expect(ssh.scripts[1]).toContain(first.problem.command);
    expect(said).toEqual(['Installing ordewell 0.18.0 into ~/.local/bin', 'Done.']);
    expect(result).toMatchObject({ ok: true, action: 'install', version: '0.18.0', connection: { target: 'me@devbox', token: 'tok', home: '/home/me' } });
    expect(ssh.scripts).toHaveLength(3);
  });

  it('on an older remote, runs the update connect showed and connects to the new version', async () => {
    let updated = false;
    const ssh = fakeSsh((script) => {
      if (isConnect(script)) return { stdout: updated ? READY : READY.replace('0.18.0', '0.17.6') };
      updated = true;
      return { stdout: 'ordewell-remote home /home/me\nordewell-remote before 0.17.6\nRunning: npm install -g ordewell@latest\nordewell-remote status 0\nordewell-remote version 0.18.0\n' };
    });
    let probed = 0;
    const probe = async (): Promise<DaemonProbe> => (probed++ === 0 ? daemon(4, '0.17.6') : daemon(5));
    const first = await connectRemote('devbox', { ...deps(ssh, daemon(5)), probe });
    if (first.ok) throw new Error('expected a mismatch');
    expect(first.problem).toMatchObject({ kind: 'mismatch', command: 'ordewell update', install: { action: 'update', os: 'posix' } });

    const result = await installRemote('devbox', first.problem.install!, { ...deps(ssh, daemon(5)), probe });
    expect(ssh.scripts[1]).toContain('ordewell update');
    expect(result).toMatchObject({ ok: true, action: 'update', version: '0.18.0', previousVersion: '0.17.6' });
  });

  it('stops at a failed command with that command to run by hand, and connects to nothing', async () => {
    const ssh = fakeSsh(() => ({ stdout: 'ordewell-remote home /home/me\ncurl: (6) Could not resolve host: ordewell.ai\nordewell-remote status 6\n' }));
    const result = await installRemote('devbox', { action: 'install', os: 'posix' }, deps(ssh, daemon(5)));
    expect(result).toEqual({
      ok: false,
      action: 'install',
      step: 'install',
      problem: {
        kind: 'install-failed',
        message: 'Installing Ordewell on devbox failed (exit 6): curl: (6) Could not resolve host: ordewell.ai. Run this on devbox yourself, then connect again.',
        command: 'curl -fsSL https://ordewell.ai/install.sh | sh',
      },
    });
    expect(ssh.scripts).toHaveLength(1);
  });

  it('fails when the command ended well but no ordewell answers after it, as when the download came back empty', async () => {
    const ssh = fakeSsh(() => ({ stdout: 'ordewell-remote home /home/me\nordewell-remote status 0\n' }));
    const result = await installRemote('devbox', { action: 'install', os: 'posix' }, deps(ssh, daemon(5)));
    expect(!result.ok && result.problem).toMatchObject({ kind: 'install-failed', message: expect.stringContaining('no ordewell answers there'), command: 'curl -fsSL https://ordewell.ai/install.sh | sh' });
  });

  it('words an ssh that would prompt as connecting does, and still gives the command', async () => {
    const ssh = fakeSsh(() => ({ code: 255, stderr: 'me@devbox: Permission denied (publickey,password).' }));
    const result = await installRemote('me@devbox', { action: 'update', os: 'posix' }, deps(ssh, daemon(5)));
    expect(!result.ok && result.problem).toMatchObject({ kind: 'install-failed', message: expect.stringContaining('never asks for one'), command: 'ordewell update' });
  });

  it('runs nothing of the POSIX install where a Windows sh answers', async () => {
    const ssh = fakeSsh(() => ({ stdout: 'ordewell-remote windows\n' }));
    const result = await installRemote('devbox', { action: 'install', os: 'posix' }, deps(ssh, daemon(5)));
    expect(!result.ok && result.problem).toEqual({
      kind: 'install-failed', message: 'devbox is a Windows machine. Run this on devbox yourself, then connect again.', command: 'npm install -g ordewell',
    });
  });

  it('gives up after its time limit, saying the install may still run there', async () => {
    const seen: Array<number | undefined> = [];
    const ssh = fakeSsh((_script, options) => { seen.push(options?.timeoutMs); return { code: null, timedOut: true }; });
    const result = await installRemote('devbox', { action: 'install', os: 'posix' }, deps(ssh, daemon(5), { installTimeoutMs: 120_000 }));
    expect(seen).toEqual([120_000]);
    expect(!result.ok && result.problem.message).toBe('Installing Ordewell on devbox did not finish within 2 minutes, and may still be running there. Run this on devbox yourself, then connect again.');
  });

  it('runs ten minutes at most unless told otherwise', async () => {
    const seen: Array<number | undefined> = [];
    const ssh = fakeSsh((_script, options) => { seen.push(options?.timeoutMs); return { stdout: 'ordewell-remote status 1\n' }; });
    await installRemote('devbox', { action: 'install', os: 'posix' }, deps(ssh, daemon(5)));
    expect(seen).toEqual([600_000]);
  });

  it('fails an update that leaves the same version, rather than offer it again', async () => {
    const ssh = fakeSsh(() => ({ stdout: 'ordewell-remote home /h\nordewell-remote before 0.17.6\nThis copy runs through npx. Nothing was run.\nordewell-remote status 0\nordewell-remote version 0.17.6\n' }));
    const result = await installRemote('devbox', { action: 'update', os: 'posix' }, deps(ssh, daemon(5)));
    expect(!result.ok && result.problem).toEqual({
      kind: 'install-failed',
      message: 'Ordewell on devbox is still 0.17.6 after the update. Run this on devbox yourself, then connect again.',
      command: 'ordewell update',
    });
  });

  it('offers the install when an update finds no Ordewell there', async () => {
    const ssh = fakeSsh(() => ({ stdout: MISSING }));
    const result = await installRemote('devbox', { action: 'update', os: 'posix' }, deps(ssh, daemon(5)));
    expect(!result.ok && result.problem).toMatchObject({
      kind: 'not-installed', command: 'curl -fsSL https://ordewell.ai/install.sh | sh', install: { action: 'install', os: 'posix' },
    });
  });

  it('keeps the version it installed when the connect after it fails', async () => {
    const ssh = fakeSsh((script) => (isConnect(script)
      ? { stdout: 'ordewell-remote home /h\nordewell-remote version 0.18.0\nordewell-remote daemon-failed\nordewell-remote log port in use\n' }
      : { stdout: 'ordewell-remote status 0\nordewell-remote version 0.18.0\n' }));
    const result = await installRemote('devbox', { action: 'install', os: 'posix' }, deps(ssh, daemon(5)));
    expect(result).toMatchObject({ ok: false, step: 'ssh', version: '0.18.0', problem: { kind: 'daemon-failed' } });
  });

  it.each([
    'devbox; rm -rf ~', '$(touch pwned)', '`id`', '-oProxyCommand=touch pwned', 'me@-oProxyCommand=x', 'a b', 'devbox\nid', "dev'box", 'dev|box', '',
  ])('refuses the target %j before running anything', async (target) => {
    const ssh = fakeSsh(() => ({ stdout: 'ordewell-remote status 0\nordewell-remote version 0.18.0\n' }));
    const result = await installRemote(target, { action: 'install', os: 'posix' }, deps(ssh, daemon(5)));
    expect(result).toMatchObject({ ok: false, step: 'ssh', problem: { kind: 'target' } });
    expect(ssh.targets).toEqual([]);
  });

  it('never puts the target into the script it runs there', async () => {
    const ssh = fakeSsh(() => ({ stdout: 'ordewell-remote status 1\n' }));
    await installRemote('someone@build-01.example.com', { action: 'install', os: 'posix' }, deps(ssh, daemon(5)));
    expect(ssh.targets).toEqual(['someone@build-01.example.com']);
    expect(ssh.scripts[0]).not.toContain('build-01');
  });

  it('runs only the commands it has, whatever a caller passes as the offer', async () => {
    const ssh = fakeSsh(() => ({}));
    const offer = { action: 'rm -rf ~', os: 'posix' } as unknown as Parameters<typeof installRemote>[1];
    const result = await installRemote('devbox', offer, deps(ssh, daemon(5)));
    expect(result).toMatchObject({ ok: false, step: 'install', problem: { kind: 'install-failed' } });
    expect(ssh.scripts).toEqual([]);
  });
});

describe('installRemote on a Windows machine', () => {
  it('installs from npm with PowerShell, where connect found no Ordewell', async () => {
    let installed = false;
    const commands: Array<readonly string[] | undefined> = [];
    const ssh = fakeSsh((script, options) => {
      commands.push(options?.command);
      // No sh answers there, so connecting asks PowerShell.
      if (options?.command?.[0] === 'sh') return { code: 1, stdout: '' };
      if (isConnect(script)) return { stdout: installed ? 'ordewell-remote home C:\\Users\\me\r\nordewell-remote version 0.18.0\r\nordewell-remote token tok\r\n' : 'ordewell-remote home C:\\Users\\me\r\nordewell-remote missing\r\n' };
      installed = true;
      return { stdout: 'added 1 package\r\nordewell-remote status 0\r\nordewell-remote version 0.18.0\r\n' };
    });
    const first = await connectRemote('winbox', deps(ssh, daemon(5)));
    if (first.ok) throw new Error('expected no Ordewell there');
    expect(first.problem).toMatchObject({ command: 'npm install -g ordewell', install: { action: 'install', os: 'windows' } });

    const said: string[] = [];
    commands.length = 0;
    const result = await installRemote('winbox', first.problem.install!, deps(ssh, daemon(5), { onOutput: (line) => said.push(line) }));
    expect(commands[0]?.[0]).toBe('powershell');
    expect(ssh.scripts[2]).toContain('& $npm.Source install -g ordewell');
    expect(said).toEqual(['added 1 package']);
    expect(result).toMatchObject({ ok: true, version: '0.18.0', connection: { os: 'windows', home: 'C:\\Users\\me' } });
  });

  it('offers the update on an older one, and runs it with the ordewell there', async () => {
    const commands: Array<readonly string[] | undefined> = [];
    const ssh = fakeSsh((script, options) => {
      commands.push(options?.command);
      if (options?.command?.[0] === 'sh') return { code: 1, stdout: '' };
      if (isConnect(script)) return { stdout: 'ordewell-remote home C:\\Users\\me\r\nordewell-remote version 0.17.6\r\nordewell-remote token tok\r\n' };
      return { stdout: 'ordewell-remote before 0.17.6\r\nordewell-remote status 0\r\nordewell-remote version 0.18.0\r\n' };
    });
    const first = await connectRemote('winbox', deps(ssh, daemon(4, '0.17.6')));
    if (first.ok) throw new Error('expected a mismatch');
    expect(first.problem).toMatchObject({ command: 'ordewell update', install: { action: 'update', os: 'windows' } });
    commands.length = 0;
    await installRemote('winbox', first.problem.install!, deps(ssh, daemon(5)));
    expect(commands[0]?.[0]).toBe('powershell');
    expect(ssh.scripts[2]).toContain('& $ordewell update');
  });
});
