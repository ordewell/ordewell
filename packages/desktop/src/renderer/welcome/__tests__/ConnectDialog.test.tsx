import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OrdewellBridge, RemoteConnectView, RemoteFolderView, RemoteHost, RemoteInstallOutput } from '../../../shared/bridge';
import { StrictMode } from 'react';
import { ConnectDialog } from '../ConnectDialog';

function installBridge({
  hosts = [{ target: 'devbox', source: 'ssh-config' }],
  connect = async (target) => ({ ok: true, target, home: '/home/me' }),
  folders = { '/home/me': ['app', 'notes'], '/home/me/app': [] },
  repos = {},
  open = async (target) => ({ ok: true, target, home: '/home/me' }),
  install = async (target) => ({ ok: true, target, home: '/home/me' }),
}: {
  hosts?: RemoteHost[];
  connect?: (target: string) => Promise<RemoteConnectView>;
  folders?: Record<string, string[]>;
  repos?: Record<string, string[]>;
  open?: (target: string, path: string) => Promise<RemoteConnectView>;
  install?: (target: string) => Promise<RemoteConnectView>;
} = {}) {
  const outputs = new Set<(delivery: RemoteInstallOutput) => void>();
  const remote = {
    hosts: vi.fn(async () => hosts),
    connect: vi.fn(connect),
    listFolder: vi.fn(async (_target: string, path: string): Promise<RemoteFolderView> => {
      const real = path === '~' ? '/home/me' : path;
      const list = folders[real];
      return list ? { ok: true, path: real, folders: list, repos: repos[real] ?? [] } : { ok: false, message: `There is no folder ${path} on devbox.` };
    }),
    openFolder: vi.fn(open),
    release: vi.fn(async () => undefined),
    install: vi.fn(install),
    onInstallOutput: vi.fn((cb: (delivery: RemoteInstallOutput) => void) => { outputs.add(cb); return () => { outputs.delete(cb); }; }),
  };
  const clipboard = { writeText: vi.fn(async () => ({ ok: true })), readText: vi.fn() };
  Object.defineProperty(window, 'ordewell', { value: { remote, clipboard } as unknown as OrdewellBridge, configurable: true, writable: true });
  const print = (target: string, line: string): void => { for (const cb of outputs) cb({ target, line }); };
  return { remote, clipboard, print };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('ConnectDialog', () => {
  it('offers the hosts main lists, connects to the one chosen, then browses its folders and opens one', async () => {
    const { remote } = installBridge();
    const onClose = vi.fn();
    render(<ConnectDialog onClose={onClose} />);
    fireEvent.click(await screen.findByRole('button', { name: 'devbox' }));
    expect(remote.connect).toHaveBeenCalledWith('devbox');
    fireEvent.click(await screen.findByRole('button', { name: 'app' }));
    await screen.findByText('/home/me/app');
    fireEvent.click(screen.getByRole('button', { name: 'Open this folder' }));
    await waitFor(() => expect(remote.openFolder).toHaveBeenCalledWith('devbox', '/home/me/app'));
    expect(remote.release).not.toHaveBeenCalled();
  });

  it('marks the folders that are git repositories', async () => {
    installBridge({ folders: { '/home/me': ['app', 'notes'] }, repos: { '/home/me': ['app'] } });
    render(<ConnectDialog onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'devbox' }));
    expect(await screen.findByRole('button', { name: 'app', description: 'Git repository' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'notes' }).getAttribute('title')).toBeNull();
  });

  it('takes a typed user@host, and refuses nothing itself: main checks the name', async () => {
    const { remote } = installBridge({ hosts: [] });
    render(<ConnectDialog onClose={() => {}} />);
    fireEvent.change(await screen.findByLabelText('Host'), { target: { value: 'me@build-2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    await waitFor(() => expect(remote.connect).toHaveBeenCalledWith('me@build-2'));
  });

  it('says why it could not connect, with the command to run and a way to copy it', async () => {
    const { clipboard } = installBridge({
      connect: async () => ({ ok: false, message: 'ssh needs a password or a key passphrase for devbox.', command: 'ssh devbox' }),
    });
    render(<ConnectDialog onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'devbox' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('ssh needs a password or a key passphrase for devbox.');
    expect(screen.getByText('ssh devbox')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Copy command' }));
    expect(clipboard.writeText).toHaveBeenCalledWith('ssh devbox');
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(await screen.findByRole('button', { name: 'devbox' })).toBeInTheDocument();
  });

  it('goes to a typed path, and says when the machine has no such folder', async () => {
    installBridge();
    render(<ConnectDialog onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'devbox' }));
    fireEvent.change(await screen.findByLabelText('Folder'), { target: { value: '/nope' } });
    fireEvent.click(screen.getByRole('button', { name: 'Go' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('There is no folder /nope on devbox.');
  });

  it('lets the connection go when closed before a folder opened', async () => {
    const { remote } = installBridge();
    const onClose = vi.fn();
    render(<ConnectDialog onClose={onClose} />);
    fireEvent.click(await screen.findByRole('button', { name: 'devbox' }));
    await screen.findByRole('button', { name: 'app' });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(remote.release).toHaveBeenCalledWith('devbox');
    expect(onClose).toHaveBeenCalled();
  });

  const never = <T,>() => new Promise<T>(() => {});

  it('lets the machine go when cancelled while still connecting', async () => {
    const { remote } = installBridge({ connect: () => never() });
    const onClose = vi.fn();
    render(<ConnectDialog onClose={onClose} />);
    fireEvent.click(await screen.findByRole('button', { name: 'devbox' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(remote.release.mock.calls).toEqual([['devbox']]);
    expect(onClose).toHaveBeenCalled();
  });

  it('lets the machine go when it is taken down while still connecting', async () => {
    const { remote } = installBridge({ connect: () => never() });
    const view = render(<ConnectDialog onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'devbox' }));
    view.unmount();
    await waitFor(() => expect(remote.release.mock.calls).toEqual([['devbox']]));
  });

  it('calls off a folder being opened when cancelled', async () => {
    const { remote } = installBridge({ open: () => never() });
    render(<ConnectDialog onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'devbox' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Open this folder' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(remote.release).toHaveBeenCalledWith('devbox');
  });

  it('calls off a recent folder being reopened when cancelled, and only then', async () => {
    const { remote } = installBridge({ open: () => never() });
    // As the app renders it: StrictMode takes every effect down once and puts it back.
    render(<StrictMode><ConnectDialog onClose={() => {}} reopen={{ target: 'devbox', path: '/srv/app' }} /></StrictMode>);
    await waitFor(() => expect(remote.openFolder).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(remote.release).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(remote.release.mock.calls).toEqual([['devbox']]);
  });

  it('reopens a recent remote folder straight away, and shows the problem when it cannot', async () => {
    const { remote } = installBridge({ open: async () => ({ ok: false, message: 'Ordewell is not installed on devbox.', command: 'curl -fsSL https://ordewell.ai/install.sh | sh' }) });
    render(<ConnectDialog onClose={() => {}} reopen={{ target: 'devbox', path: '/srv/app' }} />);
    await waitFor(() => expect(remote.openFolder).toHaveBeenCalledWith('devbox', '/srv/app'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Ordewell is not installed on devbox.');
    expect(screen.getByText('curl -fsSL https://ordewell.ai/install.sh | sh')).toBeInTheDocument();
  });
});

const NOT_INSTALLED: RemoteConnectView = {
  ok: false,
  message: 'Ordewell is not installed on devbox. Install it there, then connect again.',
  command: 'curl -fsSL https://ordewell.ai/install.sh | sh',
  install: { action: 'install', os: 'posix' },
};
const OUTDATED: RemoteConnectView = {
  ok: false,
  message: 'devbox runs Ordewell 0.10.0, which this app cannot drive. Update Ordewell there, then connect again.',
  command: 'ordewell update',
  install: { action: 'update', os: 'posix' },
};

describe('ConnectDialog, installing or updating Ordewell there', () => {
  it('offers Install when Ordewell is not there, and keeps the command to run by hand', async () => {
    installBridge({ connect: async () => NOT_INSTALLED });
    render(<ConnectDialog onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'devbox' }));
    expect(await screen.findByRole('button', { name: 'Install Ordewell on devbox' })).toBeInTheDocument();
    expect(screen.getByText('curl -fsSL https://ordewell.ai/install.sh | sh')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy command' })).toBeInTheDocument();
  });

  it('offers Update when the version there is one this app cannot drive', async () => {
    installBridge({ connect: async () => OUTDATED });
    render(<ConnectDialog onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'devbox' }));
    expect(await screen.findByRole('button', { name: 'Update Ordewell on devbox' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Install/ })).toBeNull();
  });

  it('offers nothing where the problem is not one an install puts right', async () => {
    installBridge({ connect: async () => ({ ok: false, message: 'devbox did not answer.' }) });
    render(<ConnectDialog onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'devbox' }));
    await screen.findByRole('alert');
    expect(screen.queryByRole('button', { name: /Ordewell on devbox/ })).toBeNull();
  });

  it('asks first, naming the host and the exact command, and runs nothing until confirmed', async () => {
    const { remote } = installBridge({ connect: async () => NOT_INSTALLED });
    render(<ConnectDialog onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'devbox' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Install Ordewell on devbox' }));
    const ask = await screen.findByRole('alertdialog');
    expect(ask).toHaveTextContent('Run this on devbox?');
    expect(ask).toHaveTextContent('curl -fsSL https://ordewell.ai/install.sh | sh');
    expect(ask).not.toHaveTextContent('Windows');
    expect(remote.install).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    expect(await screen.findByRole('button', { name: 'Install Ordewell on devbox' })).toBeInTheDocument();
    expect(remote.install).not.toHaveBeenCalled();
  });

  it('shows progress and the output as it prints, then goes on to the folders once it connects', async () => {
    let finish: (view: RemoteConnectView) => void = () => {};
    const { remote, print } = installBridge({
      connect: async () => NOT_INSTALLED,
      install: () => new Promise((resolve) => { finish = resolve; }),
    });
    render(<ConnectDialog onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'devbox' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Install Ordewell on devbox' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Run it' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Installing Ordewell on devbox');
    expect(remote.install).toHaveBeenCalledWith('devbox');
    act(() => { print('devbox', 'added 1 package'); print('other', 'not ours'); print('devbox', 'done'); });
    expect(screen.getByLabelText('Output')).toHaveTextContent('added 1 package done');
    expect(screen.getByLabelText('Output')).not.toHaveTextContent('not ours');
    await act(async () => { finish({ ok: true, target: 'devbox', home: '/home/me' }); });
    expect(await screen.findByRole('button', { name: 'app' })).toBeInTheDocument();
  });

  it('says Updating while an update runs, and opens the folder it was asked for after a reopen', async () => {
    let calls = 0;
    const { remote } = installBridge({ open: async (target) => (calls++ === 0 ? OUTDATED : { ok: true, target, home: '/home/me' }) });
    render(<ConnectDialog onClose={() => {}} reopen={{ target: 'devbox', path: '/srv/app' }} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Update Ordewell on devbox' }));
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('ordewell update');
    fireEvent.click(screen.getByRole('button', { name: 'Run it' }));
    await waitFor(() => expect(remote.install).toHaveBeenCalledWith('devbox'));
    await waitFor(() => expect(remote.openFolder).toHaveBeenLastCalledWith('devbox', '/srv/app'));
    expect(remote.openFolder).toHaveBeenCalledTimes(2);
  });

  it('shows why it failed, keeps the command to run by hand, and offers the choice again only when there is one', async () => {
    const { clipboard } = installBridge({
      connect: async () => NOT_INSTALLED,
      install: async () => ({ ok: false, message: 'Installing Ordewell on devbox failed (exit 1): no space left. Run this on devbox yourself, then connect again.', command: 'curl -fsSL https://ordewell.ai/install.sh | sh' }),
    });
    render(<ConnectDialog onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'devbox' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Install Ordewell on devbox' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Run it' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Installing Ordewell on devbox failed (exit 1): no space left.');
    expect(screen.getByText('curl -fsSL https://ordewell.ai/install.sh | sh')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Install Ordewell on devbox' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Copy command' }));
    expect(clipboard.writeText).toHaveBeenCalledWith('curl -fsSL https://ordewell.ai/install.sh | sh');
  });

  it('keeps what the install printed in view after it failed', async () => {
    const { print } = installBridge({
      connect: async () => NOT_INSTALLED,
      install: async () => ({ ok: false, message: 'Installing Ordewell on devbox failed (exit 1).', command: 'curl -fsSL https://ordewell.ai/install.sh | sh' }),
    });
    render(<ConnectDialog onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'devbox' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Install Ordewell on devbox' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Run it' }));
    act(() => { print('devbox', 'curl: (6) Could not resolve host'); });
    await screen.findByRole('alert');
    expect(screen.getByLabelText('Output')).toHaveTextContent('Could not resolve host');
  });

  it('says a Windows machine may need checking, and nothing more', async () => {
    installBridge({ connect: async () => ({ ...NOT_INSTALLED, ok: false, command: 'npm install -g ordewell', install: { action: 'install', os: 'windows' } }) });
    render(<ConnectDialog onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'devbox' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Install Ordewell on devbox' }));
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('may need checking on Windows');
  });
});

describe('ConnectDialog, a Windows machine', () => {
  it('browses folders with their drive letters and backslashes, up to the drive, and says it is a preview', async () => {
    const { remote } = installBridge({
      connect: async (target) => ({ ok: true, target, home: 'C:\\Users\\me' }),
      folders: { 'C:\\Users\\me': ['app'], 'C:\\Users\\me\\app': [], 'C:\\Users': ['me'], 'C:\\': ['Users'] },
    });
    render(<ConnectDialog onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'devbox' }));
    fireEvent.click(await screen.findByRole('button', { name: 'app' }));
    await screen.findByText('C:\\Users\\me\\app');
    expect(screen.getByRole('dialog')).toHaveTextContent('On devbox (preview)');

    for (const parent of ['C:\\Users\\me', 'C:\\Users', 'C:\\']) {
      fireEvent.click(await screen.findByRole('button', { name: 'Up' }));
      await waitFor(() => expect(remote.listFolder).toHaveBeenLastCalledWith('devbox', parent));
      await screen.findByText(parent);
    }
    expect(screen.queryByRole('button', { name: 'Up' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Users' }));
    await waitFor(() => expect(remote.listFolder).toHaveBeenLastCalledWith('devbox', 'C:\\Users'));
  });
});
