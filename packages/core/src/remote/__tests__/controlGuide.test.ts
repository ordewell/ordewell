import { describe, expect, it } from 'vitest';
import { folderWord, otherMachineGuide, remoteControlGuide, remoteGuideText, sshOsOf, type RemoteGuideInput } from '../controlGuide';

const here = (input: Partial<RemoteGuideInput> = {}): RemoteGuideInput => ({
  client: 'tui',
  folder: '/home/ada/app',
  os: 'linux',
  user: 'ada',
  hostname: 'box',
  port: 3742,
  sharedPort: 3742,
  ...input,
});

const text = (input: Partial<RemoteGuideInput> = {}): string => remoteGuideText(remoteControlGuide(here(input)));

describe('remoteControlGuide', () => {
  it('turns SSH on with Remote Login on macOS', () => {
    const out = text({ os: 'macos' });
    expect(out).toContain('System Settings, General, Sharing, and turn on Remote Login.');
    expect(out).not.toContain('systemctl');
    expect(out).not.toContain('Add-WindowsCapability');
  });

  it('installs and starts sshd on Linux', () => {
    const out = text({ os: 'linux' });
    expect(out).toContain('  sudo apt install openssh-server\n  sudo systemctl enable --now ssh');
    expect(out).toContain('the service is sshd');
    expect(out).not.toContain('Remote Login');
  });

  it('adds OpenSSH Server on Windows and says connecting to it is a preview', () => {
    const out = text({ os: 'windows' });
    expect(out).toContain('  Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0\n  Start-Service sshd\n  Set-Service -Name sshd -StartupType Automatic');
    expect(out).toContain('Connecting to a Windows computer is a preview.');
    expect(out).not.toContain('systemctl');
  });

  it.each(['macos', 'linux', 'windows'] as const)('keeps SSH off the internet on %s', (os) => {
    expect(text({ os })).toContain('Never open SSH to the internet. Use the same network, or a VPN such as Tailscale.');
  });

  it('gives the exact command and Desktop action to connect', () => {
    const out = text();
    expect(out).toContain('  ssh ada@box\n');
    expect(out).toContain('  ordewell tui --ssh ada@box /home/ada/app');
    expect(out).toContain('Connect to a machine…');
    expect(out).toContain('choose ada@box');
    expect(out).toContain('/sessions');
  });

  it('quotes a folder with spaces so every shell reads one word', () => {
    expect(text({ folder: '/home/ada/my app' })).toContain('ordewell tui --ssh ada@box "/home/ada/my app"');
    expect(text({ folder: "/home/ada/$x's" })).toContain(`ordewell tui --ssh ada@box '/home/ada/$x'\\''s'`);
  });

  it('leaves a placeholder where this computer has a name ssh would not take', () => {
    const out = text({ user: 'Ada Lovelace', hostname: '' });
    expect(out).toContain('ssh <user>@<address>');
  });

  it('says which client cannot join a terminal UI with its own server, and how to share the session', () => {
    const out = text({ port: 51515 });
    expect(out).toContain('The desktop app on another machine can join this session, but ordewell tui --ssh cannot yet.');
    expect(out).toContain('  ordewell web --daemon\n  ordewell tui --port 3742');
  });

  it('says both machines share the session when the terminal UI is on the shared server', () => {
    const out = text();
    expect(out).not.toContain('cannot yet.');
    expect(out).toContain('Both machines can use this session at the same time.');
  });

  it('tells the Desktop app to stay open', () => {
    const out = text({ client: 'desktop' });
    expect(out).toContain('Keep this app open');
    expect(out).not.toContain('ordewell tui --port');
    // A remote desktop window joins a session a terminal UI holds here.
    expect(out).not.toContain('cannot be joined');
  });

  it('says the other machine cannot reach a Desktop server on another port', () => {
    expect(text({ client: 'desktop', port: 4100 })).toContain('port 4100');
  });

  it('asks nothing to be turned on for a folder already reached over ssh', () => {
    const out = text({ remote: 'build-box', os: undefined, user: undefined, hostname: undefined });
    expect(out).toContain('This folder is on build-box, and SSH is already on there.');
    expect(out).toContain('ordewell tui --ssh build-box /home/ada/app');
    expect(out).not.toContain('Turn SSH on');
    expect(out).toContain('Never open SSH to the internet.');
  });

  it('writes no long dashes', () => {
    for (const os of ['macos', 'linux', 'windows'] as const) expect(text({ os, port: 1 })).not.toMatch(/[–—]/);
  });

  it.each([['darwin', 'macos'], ['win32', 'windows'], ['linux', 'linux'], ['freebsd', 'linux']])('reads %s as %s', (platform, os) => {
    expect(sshOsOf(platform)).toBe(os);
  });
});

describe('otherMachineGuide', () => {
  const guide = otherMachineGuide();
  const out = remoteGuideText(guide);

  it('turns SSH on for each system the other machine may run, as the guide for this computer does', () => {
    expect(guide.map((section) => section.title)).toEqual([
      'Turn SSH on there: macOS', 'Turn SSH on there: Linux', 'Turn SSH on there: Windows', 'Reach it over the network',
    ]);
    expect(out).toContain('turn on Remote Login.');
    expect(out).toContain('  sudo systemctl enable --now ssh');
    expect(out).toContain('  Start-Service sshd');
  });

  it('keeps SSH off the internet', () => {
    expect(guide.at(-1)?.lines).toEqual([{ text: 'Never open SSH to the internet. Use the same network, or a VPN such as Tailscale.' }]);
    expect(out).not.toMatch(/[–—]/);
  });
});

describe('a Windows folder in a command to copy', () => {
  // Forward slashes are read alike by sh, cmd and PowerShell, where a backslash is not.
  it.each([
    ['C:\\Users\\me\\app', 'C:/Users/me/app'],
    ['C:\\', 'C:/'],
    ['C:\\Users\\me\\My App', '"C:/Users/me/My App"'],
  ])('writes %j as %j', (folder, word) => {
    expect(folderWord(folder)).toBe(word);
  });

  it('leaves a backslash that is part of a POSIX name', () => {
    expect(folderWord('/srv/a\\b')).toBe('"/srv/a\\b"');
  });
});
