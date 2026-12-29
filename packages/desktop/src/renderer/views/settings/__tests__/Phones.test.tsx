import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PairedPhoneEntry, PhonesResponse } from '@ordewell/core';
import { qrCode } from '@ordewell/core/plan-utils';
import type { DaemonCallResult } from '../../../../shared/bridge';
import { fakeDaemon, ok } from '../../../session/__tests__/fakeDaemon';
import { Phones } from '../Phones';

const NOON = Date.parse('2026-12-23T12:00:00.000Z');
const CODE = 'i'.repeat(22);
const URI = `ordewell://pair?v=1&relay=wss%3A%2F%2Frelay.example&room=${'r'.repeat(43)}&noise=${'n'.repeat(43)}&id=${CODE}&secret=${'s'.repeat(43)}&exp=1797500300`;
const MINE: PairedPhoneEntry = { id: 'AAAAAAAAAAAAAAAAAAAAAA', name: "Ada's iPhone", pairedAt: '2026-12-01T10:00:00.000Z', lastSeen: '2026-12-23T11:55:00.000Z' };
const NEW: PairedPhoneEntry = { id: 'BBBBBBBBBBBBBBBBBBBBBB', name: 'New iPhone', pairedAt: '2026-12-23T12:00:05.000Z' };

/** The daemon's phones, as a test changes them. */
let state: PhonesResponse;
let pairs: () => DaemonCallResult | Promise<DaemonCallResult>;
let types: () => DaemonCallResult | Promise<DaemonCallResult>;
let turns: (on: boolean) => DaemonCallResult;

beforeEach(() => {
  vi.useFakeTimers({ now: NOON });
  state = { relay: 'wss://relay.ordewell.ai', link: 'connected', remote: { on: true }, phones: [MINE] };
  turns = (on) => { state = { ...state, relay: on ? 'wss://relay.ordewell.ai' : null, link: 'off', remote: { on } }; return ok(structuredClone(state)); };
  types = () => ok({ code: 'K7QF9MXT3RDW' });
  // By another machine's clock, an hour behind: the dialog must not go by it.
  pairs = () => ok({ id: CODE, uri: URI, expires: NOON / 1000 + 300 - 3600, link: 'connected' });
});
afterEach(() => { vi.useRealTimers(); });

const pass = (ms: number): Promise<void> => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

async function mount(host?: string) {
  const daemon = fakeDaemon({
    'phones.list': () => ok(structuredClone(state)),
    'phones.setRemote': (_params, body) => turns((body as { on: boolean }).on),
    'phones.pair': () => pairs(),
    'phones.typedCode': () => types(),
    'phones.endInvite': () => ok({ ended: true }),
    'phones.remove': (params) => { state = { ...state, phones: state.phones.filter((phone) => phone.id !== params?.id) }; return ok({ ok: true }); },
  });
  const view = render(<Phones host={host} />);
  await pass(0);
  return { daemon, ...view };
}

const ended = (daemon: ReturnType<typeof fakeDaemon>): unknown[] => daemon.call.mock.calls.filter(([route]) => route === 'phones.endInvite').map(([, params]) => params);

async function openDialog(): Promise<HTMLElement> {
  fireEvent.click(screen.getByRole('button', { name: 'Pair a phone' }));
  await pass(0);
  return screen.getByRole('dialog');
}

describe("Settings' Phones", () => {
  it('holds one switch and one sentence while remote access is off, and offers pairing once it is on', async () => {
    state = { relay: null, link: 'off', remote: { on: false }, phones: [] };
    const { daemon, container } = await mount();
    expect(container).toHaveTextContent(/^PhonesRemote accessPhones connect through Ordewell's relay, end-to-end encrypted: the relay cannot read what passes\.$/);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    const box = screen.getByRole('checkbox', { name: /^Remote access/ });
    expect(box).not.toBeChecked();

    fireEvent.click(box);
    await pass(0);
    expect(daemon.call).toHaveBeenCalledWith('phones.setRemote', undefined, { on: true });
    expect(box).toBeChecked();
    expect(screen.getByRole('button', { name: 'Pair a phone' })).toBeInTheDocument();
    expect(container).not.toHaveTextContent('Preview');
  });

  it('keeps the paired phones listed once it is off, says they cannot connect, and still removes one', async () => {
    await mount();
    fireEvent.click(screen.getByRole('checkbox', { name: /^Remote access/ }));
    await pass(0);
    expect(screen.queryByRole('button', { name: 'Pair a phone' })).not.toBeInTheDocument();
    expect(screen.getByRole('listitem')).toHaveTextContent("Ada's iPhone");
    expect(screen.getByText('These phones cannot connect while it is off.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: "Remove Ada's iPhone" })).toBeEnabled();
  });

  it('says why it could not be turned, and shows it as it is', async () => {
    turns = () => ({ ok: false, status: 500, error: 'The switch could not be saved.' });
    await mount();
    fireEvent.click(screen.getByRole('checkbox', { name: /^Remote access/ }));
    await pass(0);
    expect(screen.getByRole('alert')).toHaveTextContent('The switch could not be saved.');
    expect(screen.getByRole('checkbox', { name: /^Remote access/ })).toBeChecked();
  });

  it('says which relay is in use and where it is set when the user named one, and changes nothing', async () => {
    state = { ...state, relay: 'wss://mine.example', remote: { on: true, setIn: '/Users/ada/.ordewell/.env' } };
    await mount();
    const box = screen.getByRole('checkbox', { name: /^Remote access/ });
    expect(box).toBeChecked();
    expect(box).toBeDisabled();
    expect(screen.getByText('Phones connect through wss://mine.example, set by ORDEWELL_RELAY_URL in /Users/ada/.ordewell/.env.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Pair a phone' })).toBeInTheDocument();
  });

  it('says in one sentence what keeps the relay away', async () => {
    const words = "The relay's daily limit is reached, so no phone can connect until 00:00 UTC.";
    state = { ...state, link: 'connecting', problem: words };
    await mount();
    expect(screen.getByRole('status')).toHaveTextContent(words);
  });

  it('is on a machine whose Ordewell is from before the switch what it was there', async () => {
    state = { relay: null, link: 'off', phones: [MINE] };
    const { container, unmount } = await mount();
    expect(container).toBeEmptyDOMElement();
    unmount();
    state = { relay: 'wss://relay.example', link: 'connected', phones: [MINE] };
    await mount();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Pair a phone' })).toBeInTheDocument();
  });

  it('is not there for an answer it cannot read', async () => {
    state = { ok: true } as unknown as PhonesResponse;
    const { container } = await mount();
    expect(container).toBeEmptyDOMElement();
  });

  it('says what is wrong with a relay that cannot be used, and offers no pairing', async () => {
    state = { relay: null, link: 'off', problem: "ORDEWELL_RELAY_URL is not a relay's address: not a WebSocket URL.", remote: { on: false, setIn: '/Users/ada/.ordewell/.env' }, phones: [] };
    await mount();
    expect(screen.getByRole('status')).toHaveTextContent("ORDEWELL_RELAY_URL is not a relay's address");
    expect(screen.queryByRole('button', { name: 'Pair a phone' })).not.toBeInTheDocument();
  });

  it('says beside a phone that its notices do not arrive, and nothing beside another', async () => {
    const words = 'Notices are not reaching this phone: the relay takes no more today.';
    state = { ...state, phones: [{ ...MINE, notices: words }, NEW] };
    await mount();
    const [mine, other] = screen.getAllByRole('listitem');
    expect(within(mine).getByText(words)).toBeInTheDocument();
    expect(other).not.toHaveTextContent('Notices');
    state = { ...state, phones: [MINE, NEW] };
    await pass(10_000);
    expect(screen.queryByText(words)).not.toBeInTheDocument();
  });

  it('lists each phone with its name and when it was last seen, and keeps that current', async () => {
    await mount();
    const row = within(screen.getByRole('list', { name: 'Paired phones' })).getByRole('listitem');
    expect(row).toHaveTextContent("Ada's iPhone");
    expect(row).toHaveTextContent('Last seen 5 minutes ago');
    state = { ...state, phones: [{ ...MINE, lastSeen: new Date(NOON).toISOString() }] };
    await pass(10_000);
    expect(row).toHaveTextContent('Last seen just now');
  });

  it('removes a phone once that is confirmed', async () => {
    const { daemon } = await mount();
    fireEvent.click(screen.getByRole('button', { name: "Remove Ada's iPhone" }));
    await pass(0);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    await pass(0);
    expect(daemon.call).not.toHaveBeenCalledWith('phones.remove', expect.anything(), undefined);

    fireEvent.click(screen.getByRole('button', { name: "Remove Ada's iPhone" }));
    await pass(0);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' }));
    await pass(0);
    expect(daemon.call).toHaveBeenCalledWith('phones.remove', { id: MINE.id }, undefined);
    expect(screen.getByText('No phones are paired with this computer.')).toBeInTheDocument();
  });

  it('leads someone without the app to the App Store from the pairing dialog, by keyboard too', async () => {
    const { daemon } = await mount();
    const dialog = await openDialog();
    const link = within(dialog).getByRole('link', { name: 'Get the iPhone app' });
    // The dialog keeps Tab to itself, so it has to hand it on to the link.
    fireEvent.keyDown(dialog, { key: 'Tab' });
    expect(link).toHaveFocus();
    // Not followed by the window itself: it opens in the person's browser.
    expect(fireEvent.click(link)).toBe(false);
    expect(daemon.openExternal).toHaveBeenCalledWith('https://apps.apple.com/app/id6852482132');
  });

  it("draws the daemon's code dark on white, and keeps its text out of the page", async () => {
    await mount();
    const dialog = await openDialog();
    const svg = within(dialog).getByRole('img', { name: 'Pairing code' });
    const dark = qrCode(URI).flatMap((row, y) => row.flatMap((on, x) => (on ? [`${x + 4} ${y + 4}`] : [])));
    expect([...svg.querySelector('path')!.getAttribute('d')!.matchAll(/M(\d+ \d+)h1v1h-1z/g)].map((match) => match[1])).toEqual(dark);
    expect(svg.querySelector('rect')).toHaveAttribute('fill', '#fff');
    expect(document.documentElement.outerHTML).not.toContain('ssssssss');
    expect(document.documentElement.outerHTML).not.toContain('ordewell://');
  });

  it('shows the same code to type under it, in groups, once the daemon has made it', async () => {
    let made = (_: DaemonCallResult): void => undefined;
    types = () => new Promise((resolve) => { made = resolve; });
    const { daemon } = await mount();
    const dialog = await openDialog();
    expect(within(dialog).getByRole('img', { name: 'Pairing code' })).toBeInTheDocument();
    expect(dialog).not.toHaveTextContent('No camera?');

    await act(async () => { made(ok({ code: 'K7QF9MXT3RDW' })); });
    expect(dialog).toHaveTextContent('No camera? Type this code in the app.');
    const typed = within(dialog).getByRole('img', { name: 'Code to type: K 7 Q F 9 M X T 3 R D W' });
    expect([...typed.children].map((group) => group.textContent)).toEqual(['K7QF', '9MXT', '3RDW']);
    expect(dialog).not.toHaveTextContent('relay');
    expect(daemon.call).toHaveBeenCalledWith('phones.typedCode', { id: CODE }, undefined);
  });

  it('shows the address of a relay the app has to be told', async () => {
    types = () => ok({ code: 'K7QF9MXT3RDW', relay: 'relay.example/mine' });
    await mount();
    expect(await openDialog()).toHaveTextContent('Your relay’s address: relay.example/mine');
  });

  it('says in one line why there is no code to type, and nothing on a daemon from before them', async () => {
    types = () => ({ ok: false, status: 409, error: 'refused', data: { error: 'No code to type: this relay does not offer them yet.', code: 'typed_code_unavailable' } });
    await mount();
    const dialog = await openDialog();
    expect(dialog).toHaveTextContent('No code to type: this relay does not offer them yet.');
    expect(within(dialog).getByRole('img', { name: 'Pairing code' })).toBeInTheDocument();

    fireEvent.keyDown(dialog, { key: 'Escape' });
    types = () => ({ ok: false, status: 404, error: 'Not found' });
    const older = await openDialog();
    expect(within(older).getByRole('img', { name: 'Pairing code' })).toBeInTheDocument();
    expect(older).not.toHaveTextContent(/to type|No camera|Not found/);
  });

  it('takes the code to type down with the other once a phone has used it or it expired', async () => {
    await mount();
    const dialog = await openDialog();
    expect(dialog).toHaveTextContent('K7QF');
    await pass(301_000);
    expect(dialog).not.toHaveTextContent('K7QF');
  });

  it('counts down by its own clock, and names the phone that took the code', async () => {
    await mount();
    const dialog = await openDialog();
    expect(dialog).toHaveTextContent('Works once, for 5:00 more');
    await pass(61_000);
    expect(dialog).toHaveTextContent('for 3:59 more');
    state = { ...state, phones: [MINE, NEW] };
    await pass(1_000);
    expect(dialog).toHaveTextContent('Paired New iPhone');
    expect(within(dialog).queryByRole('img')).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('says the code expired, takes it down, and makes a new one', async () => {
    const { daemon } = await mount();
    const dialog = await openDialog();
    await pass(301_000);
    expect(within(dialog).getByRole('alert')).toHaveTextContent('The code expired');
    expect(within(dialog).queryByRole('img')).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'New code' }));
    await pass(0);
    expect(within(dialog).getByRole('img', { name: 'Pairing code' })).toBeInTheDocument();
    expect(daemon.call.mock.calls.filter(([route]) => route === 'phones.pair')).toHaveLength(2);
  });

  it('says why no code could be made, and that a lost relay holds a phone up', async () => {
    pairs = () => ({ ok: false, status: 500, error: 'Could not pair a phone.' });
    await mount();
    const dialog = await openDialog();
    expect(within(dialog).getByRole('alert')).toHaveTextContent('Could not pair a phone.');
    pairs = () => ok({ id: CODE, uri: URI, expires: 0, link: 'connecting' });
    state = { ...state, link: 'connecting', problem: 'The relay could not be reached.' };
    fireEvent.click(within(dialog).getByRole('button', { name: 'New code' }));
    await pass(1_000);
    expect(dialog).toHaveTextContent('The relay could not be reached. No phone can pair until the relay is connected.');
  });

  it('closes on Escape and gives focus back', async () => {
    await mount();
    const dialog = await openDialog();
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Pair a phone' })).toHaveFocus();
  });

  // Nobody would be told which phone took it (ADR-0088).
  it.each<[string, (dialog: HTMLElement, unmount: () => void) => void]>([
    ['its dialog is closed', (dialog) => fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))],
    ['Settings is closed with it', (_dialog, unmount) => unmount()],
  ])('ends the code when %s', async (_when, close) => {
    const { daemon, unmount } = await mount();
    const dialog = await openDialog();
    expect(dialog).toHaveTextContent('while this is open');
    expect(ended(daemon)).toEqual([]);
    close(dialog, unmount);
    await pass(0);
    expect(ended(daemon)).toEqual([{ id: CODE }]);
  });

  it('ends a code that came after its dialog was closed', async () => {
    const { daemon } = await mount();
    let answer = (_result: DaemonCallResult): void => undefined;
    pairs = () => new Promise<DaemonCallResult>((resolve) => { answer = resolve; });
    const dialog = await openDialog();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    answer(ok({ id: CODE, uri: URI, expires: 0, link: 'connected' }));
    await pass(0);
    expect(ended(daemon)).toEqual([{ id: CODE }]);
  });

  it('has no code to end once a phone took it', async () => {
    const { daemon } = await mount();
    const dialog = await openDialog();
    state = { ...state, phones: [MINE, NEW] };
    await pass(1_000);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
    await pass(0);
    expect(ended(daemon)).toEqual([]);
  });

  it('names the other machine in a window on one', async () => {
    await mount('devbox');
    expect(screen.getByText('A paired iPhone has full control of the sessions on devbox.')).toBeInTheDocument();
  });

  it.each([true, false])("shows another machine's switch and turns it for nobody: on is %s", async (on) => {
    state = { ...state, relay: on ? 'wss://relay.ordewell.ai' : null, remote: { on } };
    const { daemon } = await mount('devbox');
    const box = screen.getByRole<HTMLInputElement>('checkbox', { name: /^Remote access/ });
    expect(box.checked).toBe(on);
    expect(box).toBeDisabled();
    expect(screen.getByText(`To turn it ${on ? 'off' : 'on'}, run \`ordewell pair ${on ? 'off' : 'on'}\` on devbox.`)).toBeInTheDocument();
    // The browser's own click, which a disabled box ignores.
    act(() => { box.click(); });
    await pass(0);
    expect(daemon.call).not.toHaveBeenCalledWith('phones.setRemote', undefined, expect.anything());
  });

  it('says no such thing where a relay named on the other machine decides', async () => {
    state = { ...state, relay: 'wss://mine.example', remote: { on: true, setIn: '/home/ada/.ordewell/.env' } };
    await mount('devbox');
    expect(screen.queryByText(/^To turn it/)).not.toBeInTheDocument();
  });
});
