import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { homedir } from 'os';
import { join } from 'path';
import { DAEMON_CONTRACT, runnerSignIn } from '@ordewell/core';
import { runEffect, type EffectDeps, type OrdewellApi } from '../effects';
import { openRemoteFolder, parseRemoteArgs, remoteEffects, type RemoteFolderLink } from '../remote';
import { fakeRemote, REMOTE_TOKEN, type FakeRemote } from './fakeRemote';

describe('parseRemoteArgs', () => {
  it.each([[[]], [['--workspace', '/x']], [['--port', '4000']]])('is a local TUI without --ssh (%j)', (args) => {
    expect(parseRemoteArgs(args)).toEqual({ ok: true });
  });

  it.each([
    [['--ssh', 'box'], { target: 'box' }],
    [['--ssh', 'ada@box', '/srv/app'], { target: 'ada@box', path: '/srv/app' }],
    [['--ssh=box', 'projects/app'], { target: 'box', path: 'projects/app' }],
    [['projects/app', '--ssh', 'box'], { target: 'box', path: 'projects/app' }],
    [['--ssh', 'box', '/srv/my app'], { target: 'box', path: '/srv/my app' }],
  ])('reads the host and the folder there from %j', (args, remote) => {
    expect(parseRemoteArgs(args)).toEqual({ ok: true, remote });
  });

  it.each([[['--ssh']], [['--ssh', '--port', '1']], [['--ssh=']]])('asks for a host when %j names none', (args) => {
    expect(parseRemoteArgs(args)).toMatchObject({ ok: false, message: expect.stringContaining('Missing value for --ssh') });
  });

  it('refuses a host that could be read as an ssh option or a shell word', () => {
    expect(parseRemoteArgs(['--ssh', 'a;rm'])).toMatchObject({ ok: false });
    expect(parseRemoteArgs(['--ssh=-oProxyCommand=x'])).toMatchObject({ ok: false });
  });

  it.each(['--port', '--workspace'])('refuses %s beside --ssh', (flag) => {
    expect(parseRemoteArgs(['--ssh', 'box', flag, '1'])).toEqual({
      ok: false,
      message: `${flag} does not apply with --ssh, which uses the other machine's shared server. Give the folder there after the host.`,
    });
  });

  it('refuses a second folder', () => {
    expect(parseRemoteArgs(['--ssh', 'box', 'a', 'b'])).toEqual({ ok: false, message: 'Usage: ordewell tui --ssh <host> [path]' });
  });
});

describe('openRemoteFolder', () => {
  let ssh: FakeRemote;
  const links: RemoteFolderLink[] = [];

  beforeEach(() => { ssh = fakeRemote(); });
  afterEach(() => {
    for (const link of links.splice(0)) link.close();
    ssh.dispose();
  });

  async function open(path?: string) {
    const said: string[] = [];
    const result = await openRemoteFolder({ target: 'box', ...(path !== undefined ? { path } : {}) }, { ssh, appVersion: '0.15.11', say: (line) => said.push(line) });
    if (result.ok) links.push(result.link);
    return { result, said };
  }

  async function linked(path?: string): Promise<RemoteFolderLink> {
    const { result } = await open(path);
    if (!result.ok) throw new Error(result.message);
    return result.link;
  }

  it('starts the shared server there, forwards to it and resolves the folder', async () => {
    const { result, said } = await open('app');
    expect(said).toEqual(['Connecting to box...']);
    expect(ssh.scripts[0]).toContain('web --daemon --port 3742');
    expect(ssh.scripts[1]).toContain("cd -- 'app'");
    if (!result.ok) throw new Error(result.message);
    expect(result.link).toMatchObject({ host: 'box', workspace: '/home/ada/app', port: ssh.forwards[0].localPort });
    expect(result.link.daemon.hostPort).toBe(3742);
    expect(result.link.daemon.token()).toBe(REMOTE_TOKEN);
  });

  it('opens the home folder there when no folder is named', async () => {
    await linked();
    expect(ssh.scripts[1]).toContain('cd -- "$HOME"');
  });

  it('closing ends the forward and runs nothing that would stop the server there', async () => {
    const link = await linked();
    link.close();
    expect(ssh.forwards[0].closed).toBe(true);
    expect(ssh.scripts).toHaveLength(2);
  });

  it('says there is no such folder, and ends the forward', async () => {
    ssh.answers.folder = () => ({ stdout: 'ordewell-remote missing\n' });
    const { result } = await open('nope');
    expect(result).toEqual({ ok: false, message: 'There is no folder nope on box.' });
    expect(ssh.forwards[0].closed).toBe(true);
  });

  it("says when the shell has turned ~ into this computer's home", async () => {
    ssh.answers.folder = () => ({ stdout: 'ordewell-remote missing\n' });
    const path = join(homedir(), 'app');
    const { result } = await open(path);
    expect(result.ok === false && result.message).toContain(`There is no folder ${path} on box.\nYour shell may have turned ~ into this computer's home folder.`);
  });

  it('prints the steps to connect once from a terminal when ssh would prompt', async () => {
    ssh.answers.connect = { code: 255, stdout: '', stderr: 'Host key verification failed.' };
    const { result } = await open('my app');
    expect(result).toEqual({
      ok: false,
      message: [
        'ssh does not know box yet and needs you to accept its host key. Connect once from a terminal, then try again.',
        '',
        '  1. Run: ssh box',
        '     Accept the host key if it asks, check that you get a shell, then type exit.',
        '  2. If ssh asked for a password or a passphrase, set up a key, or add yours to the ssh agent (ssh-add).',
        '  3. Run: ordewell tui --ssh box "my app"',
      ].join('\n'),
    });
    expect(ssh.forwards).toHaveLength(0);
  });

  it('shows the update command when the server there is older, and drives nothing', async () => {
    ssh.answers.contract = 1;
    ssh.answers.version = '0.14.0';
    ssh.answers.connect = { stdout: 'ordewell-remote home /home/ada\nordewell-remote version 0.14.0\nordewell-remote token remote-token\n' };
    const { result } = await open();
    expect(result).toEqual({
      ok: false,
      message: 'box runs Ordewell 0.14.0, which this Ordewell (0.15.11) cannot drive. Update Ordewell there, then connect again.\n\n  ordewell update',
    });
    expect(ssh.forwards[0].closed).toBe(true);
  });

  it('says to update this computer when the server there is newer', async () => {
    ssh.answers.contract = 999;
    ssh.answers.version = '9.0.0';
    const { result } = await open();
    expect(result).toEqual({
      ok: false,
      message: 'box runs Ordewell 9.0.0, which is newer than this Ordewell (0.15.11). Update this Ordewell, then connect again.\n\n  ordewell update',
    });
  });

  it('reports a forward that drops, and connects again on the same local port', async () => {
    const link = await linked();
    const dropped: string[] = [];
    link.onDrop((message) => dropped.push(message));
    ssh.forwards[0].drop();
    await expect.poll(() => dropped).toEqual([
      'Lost the connection to box: Connection to box closed by remote host. Any run there keeps going. Type /refresh to connect again.',
    ]);

    expect(await Promise.all([link.reconnect(), link.reconnect()])).toEqual([true, true]);
    expect(ssh.forwards).toHaveLength(2);
    expect(ssh.forwards[1].localPort).toBe(ssh.forwards[0].localPort);
  });

  it('says why when it cannot connect again', async () => {
    const link = await linked();
    ssh.forwards[0].drop();
    ssh.answers.connect = { code: 255, stdout: '', stderr: 'ssh: connect to host box port 22: Connection refused' };

    expect(await link.reconnect()).toBe(false);
    expect(link.unreachable()).toBe('Not connected to box. box did not answer: ssh: connect to host box port 22: Connection refused. Is SSH turned on there?');
  });

  it('does not connect again once closed', async () => {
    const link = await linked();
    link.close();
    expect(await link.reconnect()).toBe(false);
    expect(ssh.forwards).toHaveLength(1);
  });
});

describe('installing or updating Ordewell on the machine', () => {
  let ssh: FakeRemote;
  const links: RemoteFolderLink[] = [];
  const READY = 'ordewell-remote home /home/ada\nordewell-remote version 0.15.11\nordewell-remote token remote-token\n';
  beforeEach(() => {
    ssh = fakeRemote();
    ssh.answers.connect = { stdout: 'ordewell-remote home /home/ada\nordewell-remote missing\n' };
  });
  afterEach(() => {
    for (const link of links.splice(0)) link.close();
    ssh.dispose();
  });

  async function open(confirm: ((question: string) => Promise<boolean>) | undefined) {
    const said: string[] = [];
    const result = await openRemoteFolder({ target: 'box' }, { ssh, appVersion: '0.15.11', say: (line) => said.push(line), ...(confirm ? { confirm } : {}) });
    if (result.ok) links.push(result.link);
    return { result, said };
  }
  const installsRun = (): string[] => ssh.scripts.filter((script) => script.includes('install.sh') || script.includes('ordewell update'));

  it('asks first, naming the host and the exact command, then installs, shows the output and connects', async () => {
    ssh.answers.install = () => {
      ssh.answers.connect = { stdout: READY };
      return { stdout: 'Installing ordewell\nordewell-remote status 0\nordewell-remote version 0.15.11\n' };
    };
    const asked: string[] = [];
    const { result, said } = await open(async (question) => { asked.push(question); return true; });

    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('box');
    expect(asked[0]).toContain('curl -fsSL https://ordewell.ai/install.sh | sh');
    expect(asked[0]).toMatch(/^Ordewell is not installed on box\./);
    expect(asked[0]).toContain('Install Ordewell on box by running that there?');
    expect(asked[0]).not.toContain('Windows');
    expect(said).toContain('Installing Ordewell on box...');
    expect(said).toContain('  Installing ordewell');
    expect(said.at(-1)).toBe('Ordewell 0.15.11 is installed on box.');
    if (!result.ok) throw new Error(result.message);
    expect(result.link).toMatchObject({ host: 'box', workspace: '/home/ada/app' });
    expect(installsRun()).toHaveLength(1);
  });

  it('runs nothing when the answer is no, and prints the problem with the command to run by hand, as before', async () => {
    const { result } = await open(async () => false);
    expect(result).toEqual({
      ok: false,
      message: 'Ordewell is not installed on box. Install it there, then connect again.\n\n  curl -fsSL https://ordewell.ai/install.sh | sh',
    });
    expect(installsRun()).toHaveLength(0);
  });

  it('does not ask where nothing can answer', async () => {
    const { result } = await open(undefined);
    expect(result.ok).toBe(false);
    expect(installsRun()).toHaveLength(0);
  });

  it('says why an install failed, with the command to run by hand', async () => {
    ssh.answers.install = () => ({ stdout: 'curl: (6) Could not resolve host\nordewell-remote status 6\n' });
    const { result, said } = await open(async () => true);
    expect(said).toContain('  curl: (6) Could not resolve host');
    expect(result.ok).toBe(false);
    const message = result.ok ? '' : result.message;
    expect(message).toContain('Installing Ordewell on box failed (exit 6)');
    expect(message).toContain('Run this on box yourself, then connect again.');
    expect(message.trimEnd().endsWith('  curl -fsSL https://ordewell.ai/install.sh | sh')).toBe(true);
  });

  it('offers the update when the server there is older, and drives the new one after it', async () => {
    ssh.answers.contract = 1;
    ssh.answers.version = '0.14.0';
    ssh.answers.connect = { stdout: 'ordewell-remote home /home/ada\nordewell-remote version 0.14.0\nordewell-remote token remote-token\n' };
    ssh.answers.install = () => {
      ssh.answers.contract = DAEMON_CONTRACT;
      ssh.answers.version = '0.15.11';
      ssh.answers.connect = { stdout: READY };
      return { stdout: 'ordewell-remote before 0.14.0\nordewell-remote status 0\nordewell-remote version 0.15.11\n' };
    };
    const asked: string[] = [];
    const { result, said } = await open(async (question) => { asked.push(question); return true; });
    expect(asked[0]).toContain('Update Ordewell on box by running that there?');
    expect(asked[0]).toContain('ordewell update');
    if (!result.ok) throw new Error(result.message);
    expect(said.at(-1)).toBe('Ordewell on box is updated from 0.14.0 to 0.15.11.');
    expect(result.ok).toBe(true);
  });

  it('says a Windows machine may need checking, and nothing more', async () => {
    ssh.answers.windows = true;
    const asked: string[] = [];
    await open(async (question) => { asked.push(question); return false; });
    expect(asked[0]).toContain('npm install -g ordewell');
    expect(asked[0]).toContain('may need checking on Windows');
  });
});

describe('/login on another machine', () => {
  const link = { host: 'box', workspace: '/srv/app' } as RemoteFolderLink;

  async function said(effect: Parameters<typeof runEffect>[0], api: Partial<OrdewellApi> = {}): Promise<string[]> {
    const notices: string[] = [];
    await runEffect(effect, {
      ...remoteEffects(link, { updateSettings: async () => { throw new Error('unused'); } }, () => {}),
      api: api as OrdewellApi,
      dispatch: (action) => { if (action.type === 'notice') notices.push(action.message); },
    } as EffectDeps);
    return notices;
  }

  // The plain Codex and Grok logins wait for a callback on localhost, which the browser here cannot reach.
  it.each([
    ['codex', 'codex login --device-auth'],
    ['grok-build', 'grok login --device-auth'],
    ['claude-code', 'claude auth login'],
  ])('names the %s login that finishes from another machine', async (runner, command) => {
    const plain = runnerSignIn(runner)!.login!;

    expect(await said({ type: 'plannerLogin', command: plain, label: runner, runner })).toEqual([
      `Sign in on box itself: run \`ssh -t box\`, then \`${command}\` there. Then type /refresh here.`,
    ]);
  });

  it("names that login for an account too, under the account's folder there", async () => {
    const accountLogin = vi.fn(async () => ({ runner: 'codex:work', label: 'Codex · Work', argv: ['codex', 'login'], env: { CODEX_HOME: '/home/ada/.codex-work' } }));

    expect(await said({ type: 'accountLogin', runner: 'codex:work', label: 'Codex · Work' }, { accountLogin })).toEqual([
      'Sign in on box itself: run `ssh -t box`, then `CODEX_HOME=/home/ada/.codex-work codex login --device-auth` there. Then type /refresh here.',
    ]);
  });
});

describe('a Windows machine', () => {
  let ssh: FakeRemote;
  const links: RemoteFolderLink[] = [];
  beforeEach(() => {
    ssh = fakeRemote('C:\\code\\app');
    ssh.answers.windows = true;
  });
  afterEach(() => {
    for (const link of links.splice(0)) link.close();
    ssh.dispose();
  });

  const open = (path: string) => openRemoteFolder({ target: 'box', path }, { ssh, appVersion: '0.15.11', say: () => {} });

  it('has its folder resolved with PowerShell, drive letter and all', async () => {
    const result = await open('C:/code/app');
    if (!result.ok) throw new Error(result.message);
    links.push(result.link);
    expect(result.link.workspace).toBe('C:\\code\\app');
    expect(ssh.commands.at(-1)?.[0]).toBe('powershell');
    expect(ssh.scripts.at(-1)).toContain("$path = 'C:/code/app'");
  });

  it('says when the shell has eaten the backslashes of a Windows path', async () => {
    ssh.answers.folder = () => ({ stdout: 'ordewell-remote missing\n' });
    const result = await open('C:codeapp');
    expect(result).toEqual({
      ok: false,
      message: 'There is no folder C:codeapp on box.\nYour shell may have removed the backslashes. Write the path with forward slashes, as C:/Users/you, or in quotes.',
    });
  });

  it('words a sign-in there for PowerShell, with the account\'s folder', async () => {
    const result = await open('C:\\code\\app');
    if (!result.ok) throw new Error(result.message);
    links.push(result.link);
    const { login } = remoteEffects(result.link, { updateSettings: async () => { throw new Error('unused'); } }, () => {});
    await expect(login!(['codex', 'login'], { CODEX_HOME: "C:\\Users\\ada's\\work" })).rejects.toThrow(
      'Sign in on box itself: run `ssh -t box`, then `powershell`, then `$env:CODEX_HOME=\'C:\\Users\\ada\'\'s\\work\'; codex login` there. Then type /refresh here.',
    );
    await expect(login!(['claude', 'auth', 'login'])).rejects.toThrow('Sign in on box itself: run `ssh -t box`, then `claude auth login` there. Then type /refresh here.');
  });
});
