import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MachineSetupResult, MachineSetupView, OrdewellBridge, TerminalEvent, TerminalOpenResult, TerminalOpenSpec } from '../../../shared/bridge';
import { terms } from '../../test/xtermMock';
import { ConnectDialog } from '../ConnectDialog';

vi.mock('../../views/terminal/xterm', async () => (await import('../../test/xtermMock')).fakeXtermModule());

const view = (step: MachineSetupView['step'], problem?: MachineSetupView['problem']): MachineSetupResult =>
  ({ ok: true, setup: { target: 'me@box', alias: 'box', step, ...(problem ? { problem } : {}) } });

/** Main's side of the helper: where it stands, which a test moves when a terminal's program ends. */
function world(options: { start?: MachineSetupResult; tests?: MachineSetupResult[] } = {}) {
  let status = options.start ?? view('key');
  const tests = [...(options.tests ?? [view('done')])];
  const terminals: Array<{ spec: TerminalOpenSpec; emit(event: TerminalEvent): void }> = [];
  const remote = {
    hosts: vi.fn(async () => []),
    connect: vi.fn(async (target: string) => ({ ok: false as const, message: `stopped at ${target}` })),
    release: vi.fn(async () => undefined),
    setupStart: vi.fn(async () => status),
    setupStatus: vi.fn(async () => status),
    setupTest: vi.fn(async () => tests.shift() ?? view('done')),
    setupCancel: vi.fn(async () => undefined),
  };
  const terminal = {
    open: vi.fn(async (spec: TerminalOpenSpec, onEvent: (event: TerminalEvent) => void): Promise<TerminalOpenResult> => {
      terminals.push({ spec, emit: onEvent });
      return { ok: true, id: terminals.length, cwd: '/home/me', shell: 'ssh' };
    }),
    write: vi.fn(async () => undefined),
    resize: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    openLink: vi.fn(async () => ({ ok: true })),
  };
  const clipboard = { writeText: vi.fn(async () => ({ ok: true })), readText: vi.fn() };
  Object.defineProperty(window, 'ordewell', { value: { remote, terminal, clipboard } as unknown as OrdewellBridge, configurable: true, writable: true });
  return {
    remote,
    terminal,
    terminals,
    clipboard,
    /** The program in the latest terminal ends, and main now stands at `next`. */
    async end(next: MachineSetupResult, exitCode = 0) {
      status = next;
      await act(async () => { terminals[terminals.length - 1]!.emit({ kind: 'exit', exitCode }); });
    },
  };
}

async function openHelper(onClose = vi.fn()) {
  render(<ConnectDialog onClose={onClose} platform="darwin" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Set up a new machine…' }));
  return onClose;
}

function submit(machine = 'me@box', name = 'box'): void {
  fireEvent.change(screen.getByLabelText('Machine'), { target: { value: machine } });
  fireEvent.change(screen.getByLabelText('Short name'), { target: { value: name } });
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
}

afterEach(() => { vi.restoreAllMocks(); terms.length = 0; });

describe('Set up a new machine', () => {
  it('shows what only the person can do on the other machine and the network, and takes no action for it', async () => {
    const w = world();
    await openHelper();
    expect(screen.getByRole('dialog', { name: 'Set up a new machine' })).toBeInTheDocument();
    for (const title of ['Turn SSH on there: macOS', 'Turn SSH on there: Linux', 'Turn SSH on there: Windows', 'Reach it over the network']) {
      expect(screen.getByRole('heading', { name: title })).toBeInTheDocument();
    }
    expect(screen.getByText(/turn on Remote Login\./)).toBeInTheDocument();
    expect(screen.getByText('sudo systemctl enable --now ssh')).toBeInTheDocument();
    expect(screen.getByText('Start-Service sshd')).toBeInTheDocument();
    // Each system's steps fold under its name, closed; the rule about the internet is never folded away.
    for (const step of [/turn on Remote Login\./, 'sudo systemctl enable --now ssh', 'Start-Service sshd']) {
      expect(screen.getByText(step).closest('details')).not.toHaveAttribute('open');
    }
    const rule = screen.getByText('Never open SSH to the internet. Use the same network, or a VPN such as Tailscale.');
    expect(rule).toBeVisible();
    expect(rule.closest('details')).toBeNull();
    expect(w.remote.setupStart).not.toHaveBeenCalled();
    expect(w.terminal.open).not.toHaveBeenCalled();
  });

  it('runs the key and the copy in terminals, tests the name, then connects to it', async () => {
    const w = world();
    await openHelper();
    submit();
    expect(w.remote.setupStart).toHaveBeenCalledWith('me@box', 'box');

    await waitFor(() => expect(w.terminals).toHaveLength(1));
    expect(w.terminals[0]!.spec).toMatchObject({ setup: true });
    expect(screen.getByText(/type a passphrase, or press Enter twice for none/)).toBeInTheDocument();
    terms[0]!.type('\r');
    expect(w.terminal.write).toHaveBeenCalledWith(1, '\r');

    await w.end(view('copy'));
    await waitFor(() => expect(w.terminals).toHaveLength(2));
    expect(screen.getByText(/type the password for me@box at ssh's own prompt\. Ordewell does not read or keep it\./)).toBeInTheDocument();
    expect(w.remote.setupTest).not.toHaveBeenCalled();

    await w.end(view('test'));
    expect(await screen.findByText('It works. box is saved in ~/.ssh/config and logs in without a password.')).toBeInTheDocument();
    expect(w.remote.setupTest).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    await waitFor(() => expect(w.remote.connect).toHaveBeenCalledWith('box'));
    expect(w.remote.setupCancel).toHaveBeenCalled();
  });

  it('says why it cannot start, with the command to run', async () => {
    const w = world({ start: { ok: false, message: '~/.ssh/config already has a host named box. Pick another name.' } });
    await openHelper();
    submit();
    expect(await screen.findByRole('alert')).toHaveTextContent('~/.ssh/config already has a host named box. Pick another name.');
    expect(screen.getByLabelText('Machine')).toHaveValue('me@box');
    expect(w.terminal.open).not.toHaveBeenCalled();
  });

  it('keeps the terminal and what it said when a step fails, and runs it again on Try again', async () => {
    const w = world({ start: view('copy') });
    await openHelper();
    submit();
    await waitFor(() => expect(w.terminals).toHaveLength(1));
    await w.end(view('copy', { message: 'The key was not copied to me@box.' }), 255);
    expect(await screen.findByRole('alert')).toHaveTextContent('The key was not copied to me@box.');
    expect(terms[0]!.disposed).toBe(false);
    expect(w.terminals).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(w.terminals).toHaveLength(2));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('says when the terminal could not start', async () => {
    const w = world({ start: view('copy') });
    w.terminal.open.mockResolvedValueOnce({ ok: false, message: 'Could not start ssh: not found' });
    await openHelper();
    submit();
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not start ssh: not found');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('reports a failed test plainly, copies the command, and tests again', async () => {
    const w = world({
      start: view('test'),
      tests: [view('test', { message: 'The test failed: ssh still asks for a password.', command: 'ssh-add ~/.ssh/id_ed25519' }), view('done')],
    });
    await openHelper();
    submit();
    expect(await screen.findByRole('alert')).toHaveTextContent('The test failed: ssh still asks for a password.');
    fireEvent.click(screen.getByRole('button', { name: 'Copy command' }));
    expect(w.clipboard.writeText).toHaveBeenCalledWith('ssh-add ~/.ssh/id_ed25519');
    fireEvent.click(screen.getByRole('button', { name: 'Test again' }));
    expect(await screen.findByText(/It works\./)).toBeInTheDocument();
  });

  it('says when main could not answer, rather than wait for ever, and lets the step run again', async () => {
    const w = world({ start: view('test') });
    w.remote.setupStart.mockRejectedValueOnce(new Error("Error invoking remote method 'ordewell:remote.setupStart': Error: The setup takes a machine and a short name."));
    w.remote.setupTest.mockRejectedValueOnce(new Error('ssh went away'));
    await openHelper();
    submit();
    expect(await screen.findByRole('alert')).toHaveTextContent('The setup takes a machine and a short name.');
    expect(screen.getByRole('alert')).not.toHaveTextContent('invoking');
    submit();
    expect(await screen.findByText('ssh went away')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Test again' }));
    expect(await screen.findByText(/It works\./)).toBeInTheDocument();
  });

  it('drops the setup and ends its terminal when closed, and goes back to the picker on Back', async () => {
    const w = world();
    const onClose = await openHelper();
    submit();
    await waitFor(() => expect(w.terminals).toHaveLength(1));
    await waitFor(() => expect(terms[0]!.focus).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(await screen.findByRole('dialog', { name: 'Connect to a machine' })).toBeInTheDocument();
    expect(w.terminal.close).toHaveBeenCalledWith(1);
    expect(w.remote.setupCancel).toHaveBeenCalled();
    // The name just saved is offered without reopening the dialog.
    expect(w.remote.hosts).toHaveBeenCalledTimes(2);
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Set up a new machine…' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalled();
  });
});
