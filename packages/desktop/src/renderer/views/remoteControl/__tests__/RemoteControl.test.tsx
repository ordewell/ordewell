import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { registerFrameCommands } from '../../../frame/commands';
import { Frame } from '../../../frame/Frame';
import { FrameProvider, FrameStore } from '../../../frame/store';
import { resetDaemonHosts } from '../../../session/DaemonHost';
import { fakeDaemon } from '../../../session/__tests__/fakeDaemon';
import { registerViews } from '../../index';
import { resetTaskViews } from '../../task/taskView';

vi.mock('../../../monaco', async () => (await import('../../../test/monacoMock')).fakeMonacoModule());

beforeAll(() => {
  class Observer { observe() {} unobserve() {} disconnect() {} }
  Object.assign(globalThis, { ResizeObserver: Observer });
});

const WORKSPACE = '/work/acme';

let offs: Array<() => void> = [];
afterEach(() => {
  for (const off of offs) off();
  offs = [];
  resetDaemonHosts();
  resetTaskViews();
});

/** A window on this computer, or on `host`, with main's account of the machine. */
async function open({ platform = 'linux', host, port = 3742 }: { platform?: string; host?: string; port?: number } = {}) {
  const daemon = fakeDaemon({});
  const writeText = vi.fn(async (_text: string) => ({ ok: true }));
  const status = { state: 'connected', port, owned: true, daemon: { version: '0.15.11', contract: 6 } } as const;
  Object.assign(window.ordewell, {
    app: { ...window.ordewell.app, info: vi.fn(async () => ({ version: '0.15.11', contract: 6, platform, theme: 'dark', computer: { user: 'ada', hostname: 'studio.local', sharedPort: 3742 } })) },
    clipboard: { ...window.ordewell.clipboard, writeText },
  });
  daemon.setStatus(status);
  const store = new FrameStore({ workspace: WORKSPACE, platform, ...(host !== undefined ? { host } : {}) });
  offs.push(registerFrameCommands(store), registerViews(store.api));
  render(<FrameProvider value={store}><Frame daemon={status} /></FrameProvider>);
  fireEvent.click(within(screen.getByRole('banner')).getByRole('button', { name: 'More actions' }));
  await act(async () => {
    fireEvent.click(screen.getByRole('menuitem', { name: 'Control from another machine' }));
  });
  const page = await screen.findByRole('article', { name: 'Control from another machine' });
  return { page, writeText };
}

const commands = (page: HTMLElement): string[] => Array.from(page.querySelectorAll('code'), (code) => code.textContent ?? '');

describe('Control from another machine', () => {
  it.each([
    ['darwin', /turn on Remote Login/],
    ['linux', /Install the SSH server and start it/],
    ['win32', /In PowerShell, run as administrator/],
  ])('is in the title bar\'s ⋯ menu, with the %s steps to turn SSH on', async (platform, step) => {
    const { page } = await open({ platform });
    expect(within(page).getByText(step)).toBeInTheDocument();
    expect(within(page).getByText(/Never open SSH to the internet/)).toBeInTheDocument();
    expect(commands(page)).toContain('ssh ada@studio.local');
    expect(commands(page)).toContain(`ordewell tui --ssh ada@studio.local ${WORKSPACE}`);
    expect(within(page).getByText(/choose Connect to a machine… on the Welcome window/)).toBeInTheDocument();
    expect(within(page).getByText(/Keep this app open/)).toBeInTheDocument();
  });

  it('copies a command through main', async () => {
    const { page, writeText } = await open();
    await act(async () => {
      fireEvent.click(within(page).getByRole('button', { name: 'Copy ssh ada@studio.local' }));
    });
    expect(writeText).toHaveBeenCalledWith('ssh ada@studio.local');
    expect(within(page).getByRole('button', { name: 'Copy ssh ada@studio.local' })).toHaveTextContent('Copied');
  });

  it('in a remote window, names that machine and asks nothing to be turned on', async () => {
    const { page } = await open({ host: 'ada@build', platform: 'darwin' });
    expect(within(page).getByText('This folder is on ada@build, and SSH is already on there.')).toBeInTheDocument();
    expect(within(page).queryByText(/Remote Login/)).not.toBeInTheDocument();
    expect(commands(page)).toContain(`ordewell tui --ssh ada@build ${WORKSPACE}`);
  });

  it('says another machine cannot reach a server on another port', async () => {
    const { page } = await open({ port: 4100 });
    expect(within(page).getByText(/server is on port 4100/)).toBeInTheDocument();
  });
});
