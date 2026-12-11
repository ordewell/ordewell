import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OrdewellBridge, RemoteConnectView, RemoteFolderView, RemoteHost } from '../../../shared/bridge';
import { StrictMode } from 'react';
import { ConnectDialog } from '../ConnectDialog';

function installBridge({
  hosts = [{ target: 'devbox', source: 'ssh-config' }],
  connect = async (target) => ({ ok: true, target, home: '/home/me' }),
  folders = { '/home/me': ['app', 'notes'], '/home/me/app': [] },
  repos = {},
  open = async (target) => ({ ok: true, target, home: '/home/me' }),
}: {
  hosts?: RemoteHost[];
  connect?: (target: string) => Promise<RemoteConnectView>;
  folders?: Record<string, string[]>;
  repos?: Record<string, string[]>;
  open?: (target: string, path: string) => Promise<RemoteConnectView>;
} = {}) {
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
  };
  const clipboard = { writeText: vi.fn(async () => ({ ok: true })), readText: vi.fn() };
  Object.defineProperty(window, 'ordewell', { value: { remote, clipboard } as unknown as OrdewellBridge, configurable: true, writable: true });
  return { remote, clipboard };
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
