import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { HandoffDigest } from '@ordewell/core';
import { MAY_NOT_BE_READABLE } from '../../chat/components/ChatInput';
import type { PhoneBridge, PhoneSessionStart } from '../bridge';
import { demoRecording, type DemoRecording } from '../demo/recording';
import { PhoneNavigation } from '../navigation';
import { PhoneRoot } from '../PhoneRoot';
import { PhoneTransport } from '../phoneTransport';
import { phoneRouteTable } from '../routes';
import { DemoComputer } from './demoComputer';

/*
 * The App Store demo, played to its end in the page a paired computer is drawn
 * by, over the very file the app ships. `demoComputer.ts` stands where the
 * app's `DemoComputer.swift` does, and `demoTrace.test.ts` holds the two to
 * the same answers.
 */

const FILE = resolve(__dirname, '../../../../../ios/OrdewellKit/Sources/OrdewellKit/Resources/demo-recording.json');
const { routes } = phoneRouteTable();

/** As SessionRoutes.swift writes a route's request, for the session on screen. */
function pathOf(route: string, params: Record<string, string>, workspace: string): { method: string; path: string } {
  const row = routes[route]!;
  const path = row.path.replace(/:([A-Za-z]+)/g, (_, name: string) => encodeURIComponent(params[name] ?? ''));
  const query = (row.query ?? []).flatMap((name) => {
    const value = name === 'workspace' ? workspace : params[name];
    return value === undefined ? [] : [`${name}=${encodeURIComponent(value)}`];
  });
  return { method: row.method, path: query.length > 0 ? `${path}?${query.join('&')}` : path };
}

let release = (): void => undefined;

/** The page of one of the demo's sessions, or of a new one. */
async function open(computer: DemoComputer, session: { id: string; workspace: string }, start?: PhoneSessionStart['start']) {
  const { id, workspace } = session;
  const leave = new Map<number, () => void>();
  const refused: string[] = [];
  const bridge = {
    ready: vi.fn(),
    call: vi.fn<PhoneBridge['call']>(async (route, params = {}, body) => {
      const { method, path } = pathOf(route, params, workspace);
      const answer = await computer.call(method, path, body);
      if (answer.status >= 400) refused.push(`${route} ${body ?? ''}`);
      return answer;
    }),
    follow: vi.fn<PhoneBridge['follow']>(async (stream, child) => {
      const path = `/ws/session/${id}${child === undefined ? '' : `/child/${child}`}?workspace=${encodeURIComponent(workspace)}`;
      leave.set(stream, computer.follow(path, (frame) => transport.events.frame(stream, frame)));
    }),
    unfollow: vi.fn<PhoneBridge['unfollow']>(async (stream) => { leave.get(stream)?.(); leave.delete(stream); }),
    ask: vi.fn<PhoneBridge['ask']>(async (_message, _detail, choices) => choices[0]!.id),
    openLink: vi.fn<PhoneBridge['openLink']>(async () => undefined),
    goTo: vi.fn<PhoneBridge['goTo']>(async () => undefined),
    screen: vi.fn<PhoneBridge['screen']>(async () => undefined),
    drafts: vi.fn<PhoneBridge['drafts']>(async () => undefined),
    pickFiles: vi.fn<PhoneBridge['pickFiles']>(async () => [{ id: 'f1', name: 'Kitchen.jpg' }]),
    pasteFile: vi.fn<PhoneBridge['pasteFile']>(async (name) => ({ id: 'f2', name })),
    takeFile: vi.fn<PhoneBridge['takeFile']>(async () => ({ name: 'Kitchen.jpg', kind: 'image' as const, preview: 'QUJD' })),
    uploadFile: vi.fn<PhoneBridge['uploadFile']>(async () => computer.call('POST', pathOf('sessions.uploadAttachment', { id }, workspace).path, JSON.stringify({ name: 'Kitchen.jpg', mime: 'image/jpeg', data: 'QUJD' }))),
    stopFile: vi.fn<PhoneBridge['stopFile']>(async () => undefined),
    dropFile: vi.fn<PhoneBridge['dropFile']>(async () => undefined),
    keepFiles: vi.fn<PhoneBridge['keepFiles']>(async () => undefined),
    project: vi.fn<PhoneBridge['project']>(async () => undefined),
    started: vi.fn<PhoneBridge['started']>(async () => undefined),
    lookAtFile: vi.fn(async () => null), showFile: vi.fn(async () => undefined),
  } satisfies PhoneBridge;
  const told: PhoneSessionStart = { sessionId: id, workspace, connected: true, scale: 1, ...(start ? { start } : {}) };
  const transport: PhoneTransport = new PhoneTransport(bridge, told);
  const navigation = new PhoneNavigation(bridge);
  let settings = (): void => undefined;
  render(<PhoneRoot start={told} bridge={bridge} transport={transport} navigation={navigation} onSettings={(listener) => { settings = listener; return () => undefined; }} onHost={(host) => { release = () => host.release(); }} />);
  await wait(0.5);
  return { bridge, refused, back: () => act(() => navigation.goBack()), settings: () => act(() => settings()) };
}

/** Seconds go by. */
const wait = (seconds: number): Promise<void> => act(async () => { await vi.advanceTimersByTimeAsync(seconds * 1000); });
const tap = async (element: HTMLElement): Promise<void> => { await act(async () => { fireEvent.click(element); }); await wait(0.2); };
const tab = (name: RegExp) => screen.getByRole('tab', { name });
const plan = () => document.querySelector<HTMLElement>('#view-plan')!;
const needs = () => document.querySelector<HTMLElement>('#view-needs')!;
const chat = () => document.querySelector<HTMLElement>('#view-chat')!;
const text = (element: Element | null): string => element?.textContent ?? '';
const groups = (): string[] => within(plan()).getAllByRole('heading').map((heading) => text(heading).replace(/^▸\s*|[\s\d]+$/g, ''));

// `vitest run -u` in packages/ui writes it after a change to demo/recording.ts.
it('is the recording of demo/recording.ts', async () => {
  await expect(`${JSON.stringify(demoRecording(), null, 1)}\n`).toMatchFileSnapshot(FILE);
});

describe('the demo the app ships', () => {
  let recording: DemoRecording;
  let computer: DemoComputer;

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-03-02T10:00:00.000Z') });
    window.HTMLElement.prototype.scrollIntoView = vi.fn();
    recording = JSON.parse(readFileSync(FILE, 'utf8')) as DemoRecording;
    computer = new DemoComputer(recording);
  });
  afterEach(() => { release(); cleanup(); vi.useRealTimers(); });

  it('plays to its end: a question, a command, and every task done', async () => {
    const main = recording.sessions[0]!;
    const page = await open(computer, main);
    expect(tab(/^Chat/).getAttribute('aria-selected')).toBe('true');
    const before = text(chat());

    // Something moves within ten seconds, and the first question comes within thirty.
    await wait(9);
    expect(text(chat())).not.toBe(before);
    await tap(tab(/^Plan/));
    expect(text(plan())).toContain('Rework the shopping list');
    expect(tab(/^Needs you$/)).toBeTruthy();
    await wait(20);
    expect(tab(/^Needs you, 1 waiting/)).toBeTruthy();
    expect(groups()).toEqual(['Needs you', 'Running', 'Next', 'Done']);

    // Nothing goes past the question by itself.
    await wait(120);
    const asked = text(tab(/^Plan/));
    await wait(60);
    expect(text(tab(/^Plan/))).toBe(asked);

    await tap(tab(/^Needs you/));
    await tap(within(needs()).getByRole('button', { name: /^Reply/ }));
    fireEvent.change(within(needs()).getByRole('textbox'), { target: { value: 'Keep the saved one, with a note' } });
    await tap(within(needs()).getByRole('button', { name: 'Reply' }));
    expect(text(needs())).toContain('Nothing needs you.');

    // The command comes next, and is refused or allowed.
    await wait(20);
    expect(text(needs())).toContain('Its runner asks');
    await tap(within(needs()).getByRole('button', { name: /^Allow: / }));
    await wait(60);
    const total = main.tasks.length;
    expect(tab(new RegExp(`^Plan, ${total} of ${total} done`))).toBeTruthy();
    expect(text(needs())).not.toContain('Its runner asks');
    expect(page.refused).toEqual([]);
  });

  it('says that it merged, where Merge was tapped', async () => {
    await open(computer, recording.sessions[0]!);
    await wait(30);
    await tap(within(needs()).getByRole('button', { name: /^Reply/ }));
    fireEvent.change(within(needs()).getByRole('textbox'), { target: { value: 'Keep the saved one, with a note' } });
    await tap(within(needs()).getByRole('button', { name: 'Reply' }));
    await wait(20);
    await tap(within(needs()).getByRole('button', { name: /^Allow: / }));
    await wait(60);
    await tap(tab(/^Plan/));
    expect(screen.queryByText('Merged into your branch.')).toBeNull();

    await tap(within(plan()).getByRole('button', { name: 'Merge all' }));
    expect(within(plan()).queryByRole('button', { name: 'Merge all' })).toBeNull();
    expect(screen.getByText('Merged into your branch.')).toBeTruthy();
    await tap(screen.getByRole('button', { name: 'OK' }));
    expect(screen.queryByText('Merged into your branch.')).toBeNull();
  });

  it('goes on another way when the command is refused', async () => {
    await open(computer, recording.sessions[0]!);
    await wait(30);
    await tap(within(needs()).getByRole('button', { name: /^Reply/ }));
    fireEvent.change(within(needs()).getByRole('textbox'), { target: { value: 'Ask first' } });
    await tap(within(needs()).getByRole('button', { name: 'Reply' }));
    await wait(20);
    await tap(within(needs()).getByRole('button', { name: /^Deny/ }));
    await tap(within(needs()).getByRole('button', { name: 'Deny' }));
    await wait(60);
    const total = recording.sessions[0]!.tasks.length;
    expect(tab(new RegExp(`^Plan, ${total} of ${total} done`))).toBeTruthy();
  });

  it('shows a task: its log, its changes with their lines, its details, and answers words typed there', async () => {
    const page = await open(computer, recording.sessions[0]!);
    await tap(tab(/^Plan/));
    await tap(within(plan()).getByRole('button', { name: /^Done/ }));
    await tap(within(plan()).getByRole('button', { name: /Keep saved recipes/ }));
    await tap(screen.getByRole('tab', { name: 'Changes' }));
    const files = screen.getByRole('list', { name: 'Changed files' });
    const file = within(files).getAllByRole('button')[0]!;
    await tap(file);
    expect(files.querySelectorAll('.phone-patch-added').length).toBeGreaterThan(3);
    await tap(screen.getByRole('tab', { name: 'Details' }));
    expect(screen.getAllByRole('region', { name: 'Handoff' })[0]!.textContent).toContain('9 tests');
    page.back();
    await tap(within(plan()).getByRole('button', { name: /Rework the shopping list/ }));
    expect(page.bridge.screen.mock.lastCall?.[0]).toContain('Rework the shopping list');
    // A subplanner's chat opens with what it was asked, once.
    expect(screen.getAllByText('Let the shopping list add up what several recipes need.', { selector: '.phone-session:not([hidden]) .chat-msg *' })).toHaveLength(1);
    expect(document.querySelector('.phone-session:not([hidden]) .chat-msg')?.textContent).toContain('Let the shopping list add up');
    expect(page.refused).toEqual([]);
  });

  it('reads older messages, and answers whatever is typed', async () => {
    const page = await open(computer, recording.sessions[0]!);
    const first = recording.sessions[0]!.said[0]!.content;
    expect(text(chat())).not.toContain(first);
    // A page is drawn once its list is on screen, and jsdom gives nothing a height.
    Object.defineProperty(chat().querySelector('.message-list'), 'clientHeight', { value: 600 });
    await tap(within(chat()).getByRole('button', { name: 'Show earlier messages' }));
    await wait(1);
    expect(text(chat())).toContain(first);
    const field = within(chat()).getByRole('textbox', { name: /message/i });
    fireEvent.change(field, { target: { value: 'Could the button be blue?' } });
    await tap(within(chat()).getByRole('button', { name: /send/i }));
    await wait(8);
    expect(text(chat())).toContain('Could the button be blue?');
    expect(text(chat())).toContain(recording.words.chat);
    expect(page.refused).toEqual([]);
  });

  it('starts a session with any goal, plans it and runs it to its end', async () => {
    const id = 'session-0123456789abcdef0123456789abcdef';
    const page = await open(computer, { id, workspace: recording.projects[0]! }, { projects: recording.projects, begun: false });
    fireEvent.change(screen.getByRole('textbox', { name: 'Goal' }), { target: { value: 'Add a dark theme' } });
    await tap(screen.getByRole('button', { name: 'Start' }));
    await wait(12);
    expect(page.bridge.started).toHaveBeenCalledWith('Add a dark theme');
    expect(text(chat())).toContain('Add a dark theme');
    expect(text(chat())).toContain('This is the demo');
    await tap(tab(/^Plan/));
    await tap(within(plan()).getByRole('button', { name: 'Run' }));
    await wait(60);
    const total = recording.started.cues.flatMap((cue) => cue.plan?.tasks ?? []).length;
    expect(total).toBeGreaterThan(2);
    expect(tab(new RegExp(`^Plan, ${total} of ${total} done`))).toBeTruthy();
    expect(page.refused).toEqual([]);
  });

  it('says in one sentence what it cannot do', async () => {
    const page = await open(computer, recording.sessions[0]!);
    await tap(tab(/^Plan/));
    await tap(within(plan()).getByRole('button', { name: 'Stop' }));
    expect(page.refused).toHaveLength(1);
    expect(text(document.querySelector('.phone-problem'))).toContain('demo');
  });

  it('lets the settings be changed, for as long as it is open', async () => {
    const page = await open(computer, recording.sessions[0]!);
    page.settings();
    await wait(1);
    const autorun = screen.getByRole('switch', { name: /Autorun/ });
    expect(autorun.getAttribute('aria-checked') ?? String((autorun as HTMLInputElement).checked)).toBe('false');
    await tap(autorun);
    await wait(1);
    expect(screen.getByRole('switch', { name: /Autorun/ }).getAttribute('aria-checked') ?? String((screen.getByRole('switch', { name: /Autorun/ }) as HTMLInputElement).checked)).toBe('true');
    expect(page.refused).toEqual([]);
  });

  it('takes a photo, and shows where a plan would run', async () => {
    const page = await open(computer, recording.sessions[1]!);
    await tap(within(chat()).getByText('Where it runs'));
    expect(text(chat())).toContain('on main');
    await tap(within(chat()).getByRole('button', { name: 'Add photos or files' }));
    await wait(1);
    expect(text(chat())).toContain('Kitchen.jpg');
    expect(text(chat())).not.toContain(MAY_NOT_BE_READABLE);
    expect(page.refused).toEqual([]);
  });

  it('answers /compact as the planner, with no fault', async () => {
    const page = await open(computer, recording.sessions[2]!);
    fireEvent.change(within(chat()).getByRole('textbox', { name: /message/i }), { target: { value: '/compact' } });
    await tap(within(chat()).getByRole('button', { name: /send/i }));
    await wait(8);
    expect(text(chat())).toContain(recording.words.compact);
    expect(text(chat())).not.toContain('Could not condense');
    expect(page.refused).toEqual([]);
  });

  it('counts the lines it shows, and writes a handoff in plain words', () => {
    for (const session of [...recording.sessions, recording.started]) {
      const told: [string, HandoffDigest | null | undefined][] = [
        ...session.tasks.map((task): [string, HandoffDigest | null | undefined] => [task.id, task.handoff]),
        ...session.children.flatMap((child) => child.tasks.map((task): [string, HandoffDigest | null | undefined] => [`${child.entry.sessionId}/${task.id}`, task.handoff])),
        ...session.cues.flatMap((cue) => Object.entries(cue.tasks ?? {}).map(([id, change]): [string, HandoffDigest | null | undefined] => [id, change.handoff])),
      ];
      for (const [id, handoff] of told) {
        // A card draws a handoff as it is written, marks and all.
        expect(handoff?.summary ?? '', id).not.toContain('`');
        const files = session.changes[id];
        if (!files || !handoff?.change) continue;
        const sum = (of: 'added' | 'removed') => files.reduce((all, file) => all + file[of], 0);
        expect(handoff.change, id).toMatchObject({ files: files.length, added: sum('added'), removed: sum('removed') });
      }
    }
  });

  it('never says what it must not', () => {
    const said = JSON.stringify(recording).toLowerCase();
    for (const word of ['simulated', 'sample', 'mock', 'scripted', 'real run', '\u2014']) expect(said, word).not.toContain(word);
    expect(said).not.toMatch(/https?:/);
  });
});
