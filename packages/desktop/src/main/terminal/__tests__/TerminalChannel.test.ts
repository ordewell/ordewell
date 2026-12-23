import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { augmentedPath, clearAugmentedPathCache, remoteShellForPath } from '@ordewell/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TerminalEvent } from '../../../shared/bridge';
import { fileSystemPlacement } from '../placement';
import { TerminalChannel, type Caller } from '../TerminalChannel';
import { TerminalHost, type WordChannel } from '../TerminalHost';
import { fakeSpawn } from './fakePty';
import { addRunnerAccount, POSIX_SHELL } from '@ordewell/core';
import { homeEnv, setEnv } from '@ordewell/core/testing';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ow-chan-'));
  mkdirSync(join(root, 'api'));
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function setup(platform: NodeJS.Platform = 'darwin', words?: (file: string, env: Record<string, string>) => Promise<(WordChannel & { env: Record<string, string> }) | undefined>, more: Record<string, string> = {}) {
  const fake = fakeSpawn();
  const host = new TerminalHost(fake.spawn, { set: (fn) => { fn(); return 0; }, clear: () => undefined });
  const call = vi.fn(async (routeId: string) => (
    routeId === 'sessions.get'
      ? { ok: true, data: { run: { tasks: [{ id: 't1', order: 1, isolation: { state: 'active' } }] } } }
      : { ok: true, data: { worktrees: [] } }
  ));
  const channel = new TerminalChannel({
    host,
    placement: { ...fileSystemPlacement, call },
    platform,
    home: root,
    env: async () => ({ SHELL: '/bin/zsh', PATH: '/fixed/path:/usr/bin', ELECTRON_RUN_AS_NODE: '1', ...more }),
    ...(words ? { words } : {}),
    remote: { shellFor: () => POSIX_SHELL, call: async () => { throw new Error('this machine\'s terminal asked another'); } },
  });
  const sent: Array<{ id: number; event: TerminalEvent }> = [];
  const caller = (owner = 1): Caller => ({ owner, workspace: root, send: (id, event) => sent.push({ id, event }) });
  return { channel, fake, host, sent, caller };
}
/**
 * Runs `open` on a PATH that holds no agent: a host with Codex installed
 * would resolve `codex` to its shim, and these tests are about core's argv.
 */
async function onBarePath<T>(open: () => Promise<T>): Promise<T> {
  const original = process.env.PATH;
  process.env.PATH = join(root, 'no-bin');
  clearAugmentedPathCache();
  try {
    return await open();
  } finally {
    process.env.PATH = original;
    clearAugmentedPathCache();
  }
}
const spec = (extra: Record<string, unknown> = {}) => ({ id: 1, repo: '.', scope: { kind: 'checkout' }, cols: 90, rows: 30, ...extra });

describe('TerminalChannel (ADR-0062 G11)', () => {
  it('opens the user\'s shell in the checkout with the fixed PATH and without this app\'s own variables', async () => {
    const { channel, fake, caller } = setup();
    const result = await channel.open(caller(), spec());
    expect(result).toMatchObject({ ok: true, id: 1, shell: 'zsh' });
    const call = fake.calls[0]!;
    expect(call.file).toBe('/bin/zsh');
    expect(call.args).toEqual(['-l']);
    expect(call.cols).toBe(90);
    expect(call.env.PATH).toBe('/fixed/path:/usr/bin');
    expect(call.env).not.toHaveProperty('ELECTRON_RUN_AS_NODE');
    expect(call.cwd.endsWith(root.split('/').pop()!)).toBe(true);
  });

  it('opens PowerShell on Windows', async () => {
    const { channel, fake, caller } = setup('win32');
    const result = await channel.open(caller(), spec());
    expect(result).toMatchObject({ ok: true, shell: 'powershell' });
    expect(fake.calls[0]!.file).toBe('powershell.exe');
  });

  it('refuses malformed requests without starting anything', async () => {
    const { channel, fake, caller } = setup();
    for (const bad of [null, 'x', spec({ id: 0 }), spec({ id: 1.5 }), spec({ id: '1' }), spec({ cols: 0 }), spec({ rows: 'a' }), spec({ scope: { kind: 'pwn' } }), spec({ repo: '../..' })]) {
      expect((await channel.open(caller(), bad)).ok).toBe(false);
    }
    expect(fake.calls).toHaveLength(0);
  });

  it('refuses a task worktree while its task runs, and starts nothing', async () => {
    const { channel, fake, caller } = setup();
    const result = await channel.open(caller(), spec({ scope: { kind: 'task', sessionId: 's1', taskId: 't1' } }));
    expect(!result.ok && result.message).toContain('Task #1 is running');
    expect(fake.calls).toHaveLength(0);
  });

  it('reports a shell that cannot start instead of throwing', async () => {
    const { channel, caller } = setup();
    await channel.open(caller(), spec());
    const again = await channel.open(caller(), spec());
    expect(!again.ok && again.message).toMatch(/Could not start zsh/);
  });

  it('carries input, size and close to the caller\'s own terminals only', async () => {
    const { channel, fake, caller } = setup();
    await channel.open(caller(1), spec());
    channel.write(caller(2), 1, 'nope');
    channel.write(caller(1), 1, 'ls\r');
    channel.resize(caller(1), 1, 120, 40);
    expect(fake.ptys[0]!.write.mock.calls).toEqual([['ls\r']]);
    expect(fake.ptys[0]!.resize).toHaveBeenCalledWith(120, 40);
    channel.close(caller(2), 1);
    expect(fake.ptys[0]!.kill).not.toHaveBeenCalled();
    channel.close(caller(1), 1);
    expect(fake.ptys[0]!.kill).toHaveBeenCalledTimes(1);
  });

  it('streams output and the exit back, tagged with the terminal\'s number', async () => {
    const { channel, fake, sent, caller } = setup();
    await channel.open(caller(), spec({ id: 5 }));
    fake.ptys[0]!.emit('$ ');
    fake.ptys[0]!.exit(0);
    expect(sent).toEqual([
      { id: 5, event: { kind: 'data', data: '$ ' } },
      { id: 5, event: { kind: 'exit', exitCode: 0 } },
    ]);
  });

  it('kills a window\'s terminals when it goes', async () => {
    const { channel, fake, host, caller } = setup();
    await channel.open(caller(1), spec({ id: 1 }));
    await channel.open(caller(1), spec({ id: 2 }));
    host.closeOwner(1);
    expect(fake.ptys.every((pty) => pty.kill.mock.calls.length === 1)).toBe(true);
  });

  it('refuses a launcher\'s shell, and runs only its login there', async () => {
    const { channel, fake } = setup();
    const launcher = { owner: 9, send: () => undefined };
    expect((await channel.open(launcher, spec())).ok).toBe(false);
    expect(fake.calls).toHaveLength(0);
    expect((await channel.open(launcher, spec({ login: { runner: 'codex' } }))).ok).toBe(true);
    expect(fake.calls[0]!.cwd).toBe(root);
  });

  it('runs an agent\'s login as core\'s argv, never through a shell', async () => {
    const { channel, fake, caller } = setup();
    const result = await onBarePath(() => channel.open(caller(), spec({ login: { runner: 'codex' } })));
    expect(result).toMatchObject({ ok: true, id: 1, shell: 'codex' });
    expect(fake.calls[0]!.file).toBe('codex');
    expect(fake.calls[0]!.args).toEqual(['login']);
    expect(fake.calls[0]!.cwd.endsWith(root.split('/').pop()!)).toBe(true);
  });

  // The app started from an agent's shell or a run carries that session's
  // variables; the agent signing in here would take them for its own.
  it('runs an agent\'s login without a parent session, a run\'s marker or token, or the search key', async () => {
    const host = { CLAUDECODE: '1', VSCODE_IPC_HOOK: '/tmp/vscode-ipc-synthetic.sock', ORDEWELL_RUNNER: '4242', ORDEWELL_MCP_TOKEN_0: 'Bearer parent-synthetic', ORDEWELL_WEB_SEARCH_KEY: 'BSA-synthetic', CODEX_HOME: '/accounts/work' };
    const { channel, fake, caller } = setup('darwin', undefined, host);
    expect((await onBarePath(() => channel.open(caller(), spec({ login: { runner: 'codex' } })))).ok).toBe(true);
    const env = fake.calls[0]!.env;
    expect(Object.keys(host).filter((name) => env[name] !== undefined)).toEqual(['CODEX_HOME']);
    expect(env.PATH).toBe('/fixed/path:/usr/bin');
    expect(env).not.toHaveProperty('ELECTRON_RUN_AS_NODE');
  });

  it('looks for the agent on the PATH as it is now, since it may have been installed while the app was open', async () => {
    const { channel, caller } = setup();
    const installed = join(root, 'installed-since');
    await onBarePath(async () => {
      expect(await augmentedPath()).not.toContain(installed);
      process.env.PATH = installed;
      await channel.open(caller(), spec({ login: { runner: 'codex' } }));
      expect(await augmentedPath()).toContain(installed);
    });
  });

  it('runs a launcher\'s login in home, with no checkout to open', async () => {
    const { channel, fake } = setup();
    const result = await onBarePath(() => channel.open({ owner: 9, send: () => undefined }, spec({ login: { runner: 'codex' } })));
    expect(result).toMatchObject({ ok: true });
    expect(fake.calls[0]!.file).toBe('codex');
    expect(fake.calls[0]!.cwd).toBe(root);
  });

  it("runs a runner account's login under the account's own folder (ADR-0082)", async () => {
    const restore = setEnv(homeEnv(root));
    try {
      const account = addRunnerAccount({ runner: 'codex', label: 'Personal' });
      const { channel, fake } = setup();
      const result = await channel.open({ owner: 9, send: () => undefined }, spec({ login: { runner: 'codex:personal' } }));
      expect(result).toMatchObject({ ok: true });
      expect(fake.calls[0]!.args).toEqual(['login']);
      expect(fake.calls[0]!.env.CODEX_HOME).toBe(account.home);
      expect((await channel.open({ owner: 9, send: () => undefined }, spec({ id: 2, login: { runner: 'codex:gone' } }))).ok).toBe(false);
    } finally {
      restore();
    }
  });

  it('refuses a login Ordewell has no argv for, and starts nothing', async () => {
    const { channel, fake } = setup();
    const result = await channel.open({ owner: 9, send: () => undefined }, spec({ login: { runner: 'not-a-runner' } }));
    expect(result.ok).toBe(false);
    expect(fake.calls).toHaveLength(0);
  });

  it('starts a shell with its word link\'s variables and carries the chord to it, but gives a login none (ADR-0069)', async () => {
    const link = { env: { ZDOTDIR: '/link' }, attach: vi.fn(), write: vi.fn(), word: vi.fn(), dispose: vi.fn() };
    const words = vi.fn(async () => link);
    const { channel, fake, caller } = setup('darwin', words);
    await channel.open(caller(), spec());
    expect(words).toHaveBeenCalledWith('/bin/zsh', expect.objectContaining({ TERM: 'xterm-256color', PATH: '/fixed/path:/usr/bin' }));
    expect(fake.calls[0]!.env).toMatchObject({ ZDOTDIR: '/link', PATH: '/fixed/path:/usr/bin' });
    channel.word(caller(2), 1, 'left');
    channel.word(caller(1), 1, 'right');
    expect(link.word.mock.calls).toEqual([['right']]);

    await channel.open(caller(), spec({ id: 2, login: { runner: 'codex' } }));
    expect(words).toHaveBeenCalledTimes(1);
    expect(fake.calls[1]!.env).not.toHaveProperty('ZDOTDIR');
  });

  it('closes a word link whose shell could not start', async () => {
    const link = { env: {}, attach: vi.fn(), write: vi.fn(), word: vi.fn(), dispose: vi.fn() };
    const { channel, caller } = setup('darwin', async () => link);
    await channel.open(caller(), spec());
    expect((await channel.open(caller(), spec())).ok).toBe(false);
    expect(link.dispose).toHaveBeenCalledTimes(1);
  });
});

describe('the setup helper\'s terminal (ADR-0084 M13)', () => {
  function setupWorld(found: { ok: false; message: string } | undefined = undefined) {
    const fake = fakeSpawn();
    const host = new TerminalHost(fake.spawn, { set: (fn) => { fn(); return 0; }, clear: () => undefined });
    const order: string[] = [];
    const exited = vi.fn((_code: number, _signal?: number) => { order.push('main'); });
    const asked: number[] = [];
    const channel = new TerminalChannel({
      host,
      placement: { ...fileSystemPlacement, call: vi.fn() },
      platform: 'darwin',
      home: root,
      env: async () => ({ PATH: '/fixed/path', ELECTRON_RUN_AS_NODE: '1' }),
      setupStep: async (owner) => { asked.push(owner); return found ?? { ok: true, file: 'ssh-keygen', args: ['-t', 'ed25519'], exited }; },
      remote: { shellFor: () => POSIX_SHELL, call: async () => { throw new Error('the setup asked another machine'); } },
    });
    const sent: TerminalEvent[] = [];
    const launcher: Caller = { owner: 7, send: (_id, event) => { order.push(`page:${event.kind}`); sent.push(event); } };
    return { channel, fake, order, exited, asked, sent, launcher };
  }
  const setupSpec = { id: 1, repo: '.', scope: { kind: 'checkout' }, cols: 80, rows: 24, setup: true };

  it('runs the program main chose for that window, directly and in home, never one the page names', async () => {
    const { channel, fake, asked, launcher } = setupWorld();
    const result = await onBarePath(() => channel.open(launcher, { ...setupSpec, file: 'sh', args: ['-c', 'x'] }));
    expect(result).toEqual({ ok: true, id: 1, cwd: root, shell: 'ssh-keygen' });
    expect(asked).toEqual([7]);
    expect(fake.calls[0]).toMatchObject({ file: 'ssh-keygen', args: ['-t', 'ed25519'], cwd: root });
    expect(fake.calls[0]!.env).not.toHaveProperty('ELECTRON_RUN_AS_NODE');
  });

  it('hears how the program ended before the page does, so the page reads the next step', async () => {
    const { channel, fake, order, exited, launcher } = setupWorld();
    await onBarePath(() => channel.open(launcher, setupSpec));
    channel.write(launcher, 1, 'hunter2\n');
    expect(fake.ptys[0]!.write).toHaveBeenCalledWith('hunter2\n');
    fake.ptys[0]!.exit(0, 1);
    expect(exited).toHaveBeenCalledWith(0, 1);
    expect(order).toEqual(['main', 'page:exit']);
  });

  it('runs for a project window on this computer, in home rather than the project', async () => {
    const { channel, fake, launcher } = setupWorld();
    const project = join(root, 'project');
    await onBarePath(() => channel.open({ ...launcher, workspace: project }, setupSpec));
    expect(fake.calls[0]).toMatchObject({ file: 'ssh-keygen', cwd: root });
  });

  it('refuses a window on another machine, and passes on why there is nothing to run', async () => {
    const { channel, fake, launcher } = setupWorld();
    expect(await channel.open({ ...launcher, workspace: '/srv/app', host: 'me@devbox' }, setupSpec))
      .toEqual({ ok: false, message: 'The setup runs from a window on this computer.' });
    const idle = setupWorld({ ok: false, message: 'Start the setup first.' });
    expect(await idle.channel.open(idle.launcher, setupSpec)).toEqual({ ok: false, message: 'Start the setup first.' });
    expect(fake.calls).toHaveLength(0);
    expect(idle.fake.calls).toHaveLength(0);
  });

  it('is refused where the app offers no setup', async () => {
    const { channel, fake } = setup();
    expect(await channel.open({ owner: 7, send: () => undefined }, setupSpec)).toEqual({ ok: false, message: 'There is no setup to run.' });
    expect(fake.calls).toHaveLength(0);
  });

  it('refuses a window on another machine, which runs nothing here but ssh to it (M10)', async () => {
    const { channel, fake, asked, launcher } = setupWorld();
    expect((await channel.open({ ...launcher, workspace: '/srv/app', host: 'me@devbox' }, setupSpec)).ok).toBe(false);
    expect(asked).toEqual([]);
    expect(fake.calls).toHaveLength(0);
  });
});

describe('a terminal in a window on another machine (ADR-0084 M10)', () => {
  const HOST = 'me@devbox';
  function remote(session: unknown = {}, worktrees: unknown[] = []) {
    const fake = fakeSpawn();
    const host = new TerminalHost(fake.spawn);
    const asked: Array<{ host: string; route: string }> = [];
    const channel = new TerminalChannel({
      host,
      // This machine's own placement: a remote window must not read it.
      placement: { ...fileSystemPlacement, call: async () => { throw new Error('asked this machine\'s daemon'); } },
      platform: 'darwin',
      home: '/home/here',
      env: async () => ({ PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '1' }),
      words: async () => { throw new Error('a word link is for a shell on this machine'); },
      remote: {
        shellFor: () => ({ terminal: (cwd) => `TERMINAL ${cwd}`, login: (cwd, login) => `LOGIN ${cwd} ${JSON.stringify(login)}` }),
        call: async (target, route) => {
          asked.push({ host: target, route });
          if (route === 'accounts.list') return { ok: true, data: { accounts: [{ runnerId: 'codex:work', home: '/home/me/.ordewell/accounts/codex/work', homeVariable: 'CODEX_HOME' }] } };
          return { ok: true, data: route === 'sessions.get' ? session : { worktrees } };
        },
      },
    });
    const caller: Caller = { owner: 1, workspace: '/srv/app', host: HOST, send: () => undefined };
    /** What ssh was asked to run there: its last argument. */
    const ran = (): string => fake.calls[0]!.args.at(-1)!;
    return { channel, fake, host, caller, asked, ran };
  }
  const SSH = /(^|[\\/])ssh(\.exe)?$/;

  it('opens a shell there in the window\'s folder through `ssh -t`, with ssh the only thing run here', async () => {
    const { channel, fake, caller, ran } = remote();
    expect(await channel.open(caller, spec({ repo: 'api' }))).toEqual({ ok: true, id: 1, cwd: '/srv/app/api', shell: 'ssh' });
    const call = fake.calls[0]!;
    expect(call.file).toMatch(SSH);
    expect(call.args[0]).toBe('-t');
    expect(call.args.slice(-3, -1)).toEqual(['--', HOST]);
    expect(ran()).toBe('TERMINAL /srv/app/api');
    expect(call.cwd).toBe('/home/here');
    expect(call.env).not.toHaveProperty('ELECTRON_RUN_AS_NODE');
    expect(call.env.TERM).toBe('xterm-256color');
  });

  it('opens a stopped task\'s worktree there, as that machine\'s daemon names it', async () => {
    const session = { run: { tasks: [{ id: 't1', order: 1, isolation: { state: 'kept' } }] } };
    const worktrees = [{ path: '/srv/app/.ordewell/worktrees/r1/t1', owner: { sessionId: 's1', taskId: 't1' } }];
    const { channel, caller, asked, ran } = remote(session, worktrees);
    expect(await channel.open(caller, spec({ scope: { kind: 'task', sessionId: 's1', taskId: 't1' } }))).toMatchObject({ ok: true });
    expect(ran()).toBe('TERMINAL /srv/app/.ordewell/worktrees/r1/t1');
    expect(asked).toEqual([{ host: HOST, route: 'sessions.get' }, { host: HOST, route: 'git.branches' }]);
  });

  it('starts nothing for a path that leaves the folder, or a running task\'s worktree', async () => {
    const { channel, fake, caller } = remote({ run: { tasks: [{ id: 't1', order: 1, isolation: { state: 'active' } }] } });
    expect((await channel.open(caller, spec({ repo: '../..' }))).ok).toBe(false);
    expect((await channel.open(caller, spec({ repo: '/etc' }))).ok).toBe(false);
    expect((await channel.open(caller, spec({ scope: { kind: 'task', sessionId: 's1', taskId: 't1' } }))).ok).toBe(false);
    expect(fake.calls).toHaveLength(0);
  });

  it('runs a runner\'s own login there, in the window\'s folder', async () => {
    const { channel, caller, ran } = remote();
    expect(await channel.open(caller, spec({ login: { runner: 'claude-code' } }))).toEqual({ ok: true, id: 1, cwd: '/srv/app', shell: 'claude' });
    expect(ran()).toBe('LOGIN /srv/app {"argv":["claude","auth","login"]}');
  });

  it.each([['codex', '["codex","login","--device-auth"]'], ['grok-build', '["grok","login","--device-auth"]']])(
    'signs %s in with its device code, since its browser is not there', async (runner, argv) => {
      const { channel, caller, ran } = remote();
      await channel.open(caller, spec({ login: { runner } }));
      expect(ran()).toBe(`LOGIN /srv/app {"argv":${argv}}`);
    });

  it('signs a runner account in under the folder that machine\'s daemon names, not one of this machine\'s', async () => {
    const { channel, caller, ran, asked } = remote();
    expect(await channel.open(caller, spec({ login: { runner: 'codex:work' } }))).toMatchObject({ ok: true, shell: 'codex' });
    expect(ran()).toBe('LOGIN /srv/app {"argv":["codex","login","--device-auth"],"account":{"variable":"CODEX_HOME","home":"/home/me/.ordewell/accounts/codex/work"}}');
    expect(asked).toEqual([{ host: HOST, route: 'accounts.list' }]);
  });

  it('refuses a login for a runner that has none, and an account that machine does not hold', async () => {
    const { channel, fake, caller } = remote();
    expect(await channel.open(caller, spec({ login: { runner: 'opencode' } }))).toEqual({ ok: false, message: 'Ordewell has no login to run for opencode.' });
    expect(await channel.open(caller, spec({ login: { runner: 'codex:gone' } }))).toEqual({ ok: false, message: `No account codex:gone on ${HOST}.` });
    expect(fake.calls).toHaveLength(0);
  });

  it('counts a terminal there as busy, since this machine cannot see what runs in it', async () => {
    const { channel, host, caller } = remote();
    await channel.open(caller, spec());
    expect(host.busy((file) => file)).toBe(1);
    expect(host.busy((file) => file, 2)).toBe(0);
  });
});

describe('a terminal in a window on a Windows machine', () => {
  /** What ssh is asked to run on `winbox`, whose sshd hands commands to `defaultShell`. */
  async function opened(defaultShell?: string): Promise<string> {
    const fake = fakeSpawn();
    const asked: string[] = [];
    const channel = new TerminalChannel({
      host: new TerminalHost(fake.spawn),
      placement: { ...fileSystemPlacement, call: async () => { throw new Error('asked this machine\'s daemon'); } },
      platform: 'darwin',
      home: '/home/here',
      env: async () => ({ PATH: '/usr/bin' }),
      remote: {
        shellFor: (host, workspace) => { asked.push(host); return remoteShellForPath(workspace, defaultShell); },
        call: async () => { throw new Error('a shell asks nothing'); },
      },
    });
    const result = await channel.open({ owner: 1, workspace: 'C:\\code\\app', host: 'winbox', send: () => undefined }, spec({ repo: 'api' }));
    expect(result).toEqual({ ok: true, id: 1, cwd: 'C:\\code\\app\\api', shell: 'ssh' });
    expect(asked).toEqual(['winbox']);
    return fake.calls[0]!.args.at(-1)!;
  }

  it('runs PowerShell there, in the folder written as that machine writes it', async () => {
    const command = await opened();
    expect(command).toMatch(/^powershell -NoLogo -NoProfile -EncodedCommand [A-Za-z0-9+/=]+$/);
    expect(Buffer.from(command.split(' ').at(-1)!, 'base64').toString('utf16le')).toContain("Set-Location -LiteralPath 'C:\\code\\app\\api'");
  });

  it('quotes the command as one word where that machine\'s sshd hands it to Git Bash', async () => {
    expect(await opened('C:\\Program Files\\Git\\bin\\bash.exe')).toMatch(/^"powershell -NoLogo -NoProfile -EncodedCommand [A-Za-z0-9+/=]+"$/);
  });
});
