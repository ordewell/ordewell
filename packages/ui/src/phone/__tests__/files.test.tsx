import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createTask, RUN_SETTINGS_DEFAULTS } from '@ordewell/core';
import type { PhoneBridge, PhoneCallAnswer, PhoneFile, PhoneSessionStart } from '../bridge';
import { PhoneNavigation } from '../navigation';
import { PhoneRoot } from '../PhoneRoot';
import { PhoneTransport } from '../phoneTransport';

/*
 * Photos and PDFs from the phone, over the bridge the app answers: the app
 * picks, holds and uploads them, and the page says when.
 */

const kept = (name: string) => ({ id: `at-${name}`, sha256: 'a'.repeat(64), name, mime: name.endsWith('.pdf') ? 'application/pdf' : 'image/jpeg', bytes: 9, kind: name.endsWith('.pdf') ? 'pdf' : 'image' });
const ok = (data: unknown): PhoneCallAnswer => ({ status: 200, body: JSON.stringify(data) });

/** One computer with session s1, or none yet, and the app between it and the page. `names`: what the person picks. */
function phone({ names = ['beach.jpg'], start, drafts, history = [], status = 'pending' }: { names?: string[]; start?: PhoneSessionStart['start']; drafts?: string; history?: unknown[]; status?: string } = {}) {
  const calls: { route: string; params?: Record<string, string>; body?: Record<string, unknown> }[] = [];
  const order: string[] = [];
  const answers: Partial<Record<string, PhoneCallAnswer[]>> = {};
  const uploads: PhoneCallAnswer[] = [];
  const kit = { started: !start, drafts: drafts ?? '' };
  const task = { ...createTask({ id: 't1', order: 1, title: 'Parse the config', assignedRunner: 'claude-code' }), status, subtasks: [] };
  const tasks = () => (start ? [] : [task]);
  const plan = () => ({ tasks: tasks(), generatedAt: '', lastUpdated: '', status: 'approved', runners: ['claude-code'], conversationHistory: history });
  const run = () => ({ tasks: tasks(), runMerge: null, handoff: null, mergeResult: null, escalations: [] });
  const answer = (route: string, body: Record<string, unknown>): PhoneCallAnswer => {
    switch (route) {
      case 'sessions.load': return kit.started ? ok({ ok: true, goal: 'Ship it', plan: plan(), run: run() }) : { status: 404, body: '{"error":"Session not found","code":"session_not_found"}' };
      case 'sessions.get': return kit.started ? ok({ meta: { goal: 'Ship it' } }) : { status: 404, body: '{"error":"Session not found","code":"session_not_found"}' };
      case 'settings.get': return ok({ aiProvider: 'claude-code', orchestratorModel: 'opus', maxParallel: 3, run: { ...RUN_SETTINGS_DEFAULTS } });
      case 'runners.list': return ok({ runners: [{ id: 'claude-code', name: 'Claude Code', enabled: true, auth: { state: 'signed-in' }, readiness: { kind: 'ready' } }] });
      case 'models.list': return ok({ models: [], modelsByRunner: { 'claude-code': [{ modelId: 'opus', modelLabel: 'Opus', variants: [] }] }, orchestratorModels: [], orchestratorModel: 'opus', providers: [] });
      case 'plans.converseStart': kit.started = true; void body; return ok({ plan: plan() });
      case 'plans.converseMessage': case 'sessions.removeAttachments': return ok({ plan: plan() });
      case 'sessions.taskLog': return ok({ attempts: [1] });
      case 'sessions.taskLogAttempt': return ok({ events: [] });
      default: return ok({ ok: true });
    }
  };
  const bridge = {
    ready: vi.fn(),
    call: vi.fn<PhoneBridge['call']>(async (route, params, text) => {
      const body = text === undefined ? undefined : JSON.parse(text) as Record<string, unknown>;
      calls.push({ route, params, ...(body ? { body } : {}) });
      order.push(route);
      return answers[route]?.shift() ?? answer(route, body ?? {});
    }),
    follow: vi.fn<PhoneBridge['follow']>(async (stream) => {
      transport.events.frame(stream, JSON.stringify({ type: 'connected', sessionId: 's1' }));
      transport.events.frame(stream, JSON.stringify({ type: 'run_snapshot', sessionId: 's1', view: run(), stream: 'd1', seq: 0 }));
    }),
    unfollow: vi.fn<PhoneBridge['unfollow']>(async () => undefined),
    ask: vi.fn<PhoneBridge['ask']>(async () => null),
    openLink: vi.fn<PhoneBridge['openLink']>(async () => undefined),
    screen: vi.fn<PhoneBridge['screen']>(async () => undefined),
    drafts: vi.fn<PhoneBridge['drafts']>(async (text) => { kit.drafts = text; }),
    project: vi.fn<PhoneBridge['project']>(async () => undefined),
    started: vi.fn<PhoneBridge['started']>(async () => undefined),
    pickFiles: vi.fn<PhoneBridge['pickFiles']>(async (most) => names.slice(0, most).map((name) => ({ id: name, name }))),
    pasteFile: vi.fn<PhoneBridge['pasteFile']>(async (name) => ({ id: name, name })),
    takeFile: vi.fn<PhoneBridge['takeFile']>(async (id): Promise<PhoneFile> => ({ name: id, kind: id.endsWith('.pdf') ? 'pdf' : 'image' })),
    uploadFile: vi.fn<PhoneBridge['uploadFile']>(async (id) => { order.push(`upload ${id}`); return uploads.shift() ?? ok(kept(id)); }),
    stopFile: vi.fn<PhoneBridge['stopFile']>(async () => undefined),
    dropFile: vi.fn<PhoneBridge['dropFile']>(async () => undefined),
    keepFiles: vi.fn<PhoneBridge['keepFiles']>(async () => undefined),
    lookAtFile: vi.fn<PhoneBridge['lookAtFile']>(async () => ({ pixels: btoa('\xff\x00\x00\xff'), width: 1, height: 1 })),
    showFile: vi.fn<PhoneBridge['showFile']>(async () => undefined),
  } satisfies PhoneBridge;
  const session: PhoneSessionStart = { sessionId: 's1', workspace: '/p/site', connected: true, scale: 1, ...(start ? { start } : {}), ...(drafts ? { drafts } : {}) };
  const transport: PhoneTransport = new PhoneTransport(bridge, session);
  const of = (route: string) => calls.filter((c) => c.route === route);
  return { bridge, transport, session, calls, order, of, answers, uploads, kit, navigation: new PhoneNavigation(bridge) };
}
type Phone = ReturnType<typeof phone>;

const settle = (ms = 5) => act(async () => { await new Promise((resolve) => { setTimeout(resolve, ms); }); });
async function show(pc: Phone): Promise<Phone> {
  render(<PhoneRoot start={pc.session} bridge={pc.bridge} transport={pc.transport} navigation={pc.navigation} />);
  await settle(20);
  return pc;
}
const chat = () => within(document.querySelector<HTMLElement>('#view-chat')!);
const add = async (where = chat()) => { await act(async () => { fireEvent.click(where.getByRole('button', { name: 'Add photos or files' })); }); await settle(); };
const write = (text: string, where = chat()) => fireEvent.change(where.getByRole('textbox'), { target: { value: text } });
const send = async () => { await act(async () => { fireEvent.click(chat().getByTitle('Send')); }); await settle(); };
const names = () => screen.queryAllByRole('listitem').filter((li) => li.classList.contains('draft-file')).map((li) => li.textContent?.replace('×', ''));

describe('files of messages already sent, on a phone', () => {
  const said = [{ role: 'user', content: 'like this', timestamp: '2026-12-26T10:00:00.000Z', attachments: [kept('beach.jpg'), { ...kept('spec.pdf'), sha256: 'b'.repeat(64) }, { name: 'old.png', kind: 'image' }] }];
  beforeEach(() => {
    window.HTMLElement.prototype.scrollIntoView = vi.fn();
    vi.stubGlobal('ImageData', class { constructor(readonly data: Uint8ClampedArray, readonly width: number, readonly height: number) {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ putImageData: vi.fn() } as unknown as never);
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('asks the app for a picture small and to show a file large, and is never given a file', async () => {
    const pc = await show(phone({ history: said }));
    await waitFor(() => expect(chat().getByRole('button', { name: 'Open beach.jpg' }).querySelector('canvas')).toBeTruthy());
    expect(pc.bridge.lookAtFile.mock.calls).toEqual([['a'.repeat(64)]]);
    fireEvent.click(chat().getByRole('button', { name: 'Open beach.jpg' }));
    fireEvent.click(chat().getByRole('button', { name: 'Open spec.pdf' }));
    expect(pc.bridge.showFile.mock.calls).toEqual([['a'.repeat(64), 'beach.jpg'], ['b'.repeat(64), 'spec.pdf']]);
    expect(pc.of('sessions.attachment')).toEqual([]);
    expect(chat().queryByRole('button', { name: 'Open old.png' })).toBeNull();
    expect(chat().getByText('old.png')).toBeTruthy();
    expect(document.querySelector('img')).toBeNull();
  });

  it('keeps nothing of a picture in what it hands the app to remember', async () => {
    const pc = await show(phone({ history: said }));
    await waitFor(() => expect(document.querySelector('canvas')).toBeTruthy());
    expect(pc.kit.drafts).not.toContain('pixels');
  });

  it('asks again for a picture the connection lost, once there is one, and leaves the name after that', async () => {
    const pc = phone({ history: said });
    pc.bridge.lookAtFile.mockImplementation(async () => { pc.transport.events.status(false); return { lost: true }; });
    await show(pc);
    await waitFor(() => expect(pc.bridge.lookAtFile).toHaveBeenCalledTimes(1));
    await settle(20);
    expect(pc.bridge.lookAtFile).toHaveBeenCalledTimes(1);
    act(() => pc.transport.events.status(true));
    await waitFor(() => expect(pc.bridge.lookAtFile).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(chat().getByRole('button', { name: 'Open beach.jpg' }).textContent).toBe('beach.jpg'));
    act(() => pc.transport.events.status(true));
    await settle(20);
    expect(pc.bridge.lookAtFile).toHaveBeenCalledTimes(2);
  });
});

describe('photos and PDFs from a phone', () => {
  beforeEach(() => { window.HTMLElement.prototype.scrollIntoView = vi.fn(); });
  afterEach(() => cleanup());

  it('uploads what was picked when the message is sent, and names it in the message', async () => {
    const pc = await show(phone({ names: ['beach.jpg', 'spec.pdf'] }));
    await add();
    write('like this');
    expect(names()).toEqual(['beach.jpg', 'spec.pdf']);
    expect(pc.bridge.uploadFile).not.toHaveBeenCalled();
    await send();
    await waitFor(() => expect(pc.of('plans.converseMessage').map((c) => c.body)).toMatchObject([{ message: 'like this', attachments: [kept('beach.jpg'), kept('spec.pdf')] }]));
    expect(pc.order.filter((o) => /^upload|converse/.test(o))).toEqual(['upload beach.jpg', 'upload spec.pdf', 'plans.converseMessage']);
    expect(names()).toEqual([]);
    expect(pc.bridge.dropFile.mock.calls).toEqual([['beach.jpg'], ['spec.pdf']]);
    expect(pc.kit.drafts).toBe('');
  });

  it('keeps the words and the file through a lost connection, and sends both once when it is back', async () => {
    const pc = phone();
    pc.uploads.push({ lost: 'unanswered', error: 'The connection broke.' });
    await show(pc);
    await add();
    write('like this');
    pc.bridge.uploadFile.mockImplementationOnce(async () => { pc.transport.events.status(false); return { lost: 'unanswered', error: 'The connection broke.' }; });
    pc.uploads.length = 0;
    await send();
    await waitFor(() => expect(screen.getByText('No connection. This goes when it is back.')).toBeTruthy(), { timeout: 3000 });
    expect(names()).toEqual(['beach.jpg']);
    expect((chat().getByRole('textbox') as HTMLTextAreaElement).value).toBe('like this');
    expect(pc.of('plans.converseMessage')).toEqual([]);
    act(() => pc.transport.events.status(true));
    await waitFor(() => expect(pc.of('plans.converseMessage')).toHaveLength(1), { timeout: 3000 });
    expect(pc.bridge.uploadFile).toHaveBeenCalledTimes(2);
    await settle(50);
    expect(pc.of('plans.converseMessage')).toHaveLength(1);
  });

  it('gives the next page the files with the words, and the app only those to hold', async () => {
    const first = await show(phone());
    await add();
    write('half a thought');
    cleanup();
    const second = await show(phone({ drafts: first.kit.drafts }));
    expect(names()).toEqual(['beach.jpg']);
    expect(second.bridge.keepFiles.mock.calls).toEqual([[['beach.jpg']]]);
    await send();
    await waitFor(() => expect(second.of('plans.converseMessage').map((c) => c.body)).toMatchObject([{ message: 'half a thought', attachments: [kept('beach.jpg')] }]));
  });

  it('can be stopped while a file goes, and shows how much of it has', async () => {
    const pc = await show(phone());
    await add();
    let end: (answer: PhoneCallAnswer) => void = () => undefined;
    pc.bridge.uploadFile.mockImplementationOnce(() => new Promise((resolve) => { end = resolve; }));
    await send();
    act(() => pc.transport.events.uploaded('beach.jpg', 0.5));
    expect((screen.getByRole('progressbar', { name: 'beach.jpg sent' }) as HTMLProgressElement).value).toBe(0.5);
    await act(async () => { fireEvent.click(chat().getByTitle('Do not send')); });
    expect(pc.bridge.stopFile.mock.calls).toEqual([['beach.jpg']]);
    await act(async () => { end(ok(kept('beach.jpg'))); });
    expect(pc.of('plans.converseMessage')).toEqual([]);
    expect(names()).toEqual(['beach.jpg']);
  });

  it('keeps words that come back to the composer while a file goes', async () => {
    const pc = await show(phone({ status: 'in_progress' }));
    let refuse: (answer: PhoneCallAnswer) => void = () => undefined;
    const task = await openTask();
    const call = pc.bridge.call.getMockImplementation()!;
    pc.bridge.call.mockImplementation((route, params, body) => (route === 'plans.executeCommand' ? new Promise((resolve) => { refuse = resolve; }) : call(route, params, body)));
    write('first words', task);
    await act(async () => { fireEvent.click(task.getByRole('button', { name: 'Send' })); });
    await add(task);
    let end: (answer: PhoneCallAnswer) => void = () => undefined;
    pc.bridge.uploadFile.mockImplementationOnce(() => new Promise((resolve) => { end = resolve; }));
    await act(async () => { fireEvent.click(task.getByRole('button', { name: 'Send' })); });
    await act(async () => { refuse({ status: 400, body: '{"error":"Not now.","code":"refused"}' }); });
    await waitFor(() => expect((task.getByRole('textbox') as HTMLTextAreaElement).value).toBe('first words'));
    await act(async () => { end(ok(kept('beach.jpg'))); });
    await waitFor(() => expect(pc.of('plans.taskMessage').map((c) => c.body)).toEqual([{ message: '', attachments: [kept('beach.jpg')] }]));
    expect((task.getByRole('textbox') as HTMLTextAreaElement).value).toBe('first words');
  });

  it('says the app\'s own sentence for a file it will not send', async () => {
    const pc = phone({ names: ['clip.gif'] });
    pc.bridge.takeFile.mockResolvedValueOnce({ refused: 'clip.gif cannot be sent. Photos (JPEG, PNG, WebP, HEIC) and PDFs can.' });
    await show(pc);
    await add();
    expect(screen.getByRole('alert').textContent).toBe('clip.gif cannot be sent. Photos (JPEG, PNG, WebP, HEIC) and PDFs can.');
    expect(names()).toEqual([]);
  });

  it('hands a pasted picture to the app, which takes its place out of it, and none over 20 MB', async () => {
    const pc = await show(phone());
    const huge = new File(['x'], 'huge.png', { type: 'image/png' });
    Object.defineProperty(huge, 'size', { value: 20 * 1024 * 1024 + 1 });
    fireEvent.paste(chat().getByRole('textbox'), { clipboardData: { files: [new File(['abc'], 'shot.png', { type: 'image/png' }), huge], types: ['Files'] } });
    await waitFor(() => expect(names()).toEqual(['shot.png']));
    expect(pc.bridge.pasteFile.mock.calls).toEqual([['shot.png', btoa('abc')]]);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('huge.png is over 20 MB.'));
  });

  it('starts a session with a goal and its files, and does not upload them again for a second try', async () => {
    const pc = phone({ start: { projects: ['/p/site'], begun: false } });
    pc.answers['plans.converseStart'] = [{ lost: 'not-made', error: 'The computer is not connected.' }];
    await show(pc);
    await add(within(document.body));
    fireEvent.change(screen.getByLabelText('Goal'), { target: { value: 'Fix this screen' } });
    const start = () => screen.getByRole('button', { name: 'Start' });
    await waitFor(() => expect((start() as HTMLButtonElement).disabled).toBe(false));
    await act(async () => { fireEvent.click(start()); });
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Nothing was started.'));
    expect(names()).toEqual(['beach.jpg']);
    await act(async () => { fireEvent.click(start()); });
    await screen.findByRole('tab', { name: 'Chat' });
    expect(pc.of('plans.converseStart').map((c) => c.body)).toMatchObject([{ goal: 'Fix this screen', attachments: [kept('beach.jpg')] }, { goal: 'Fix this screen', attachments: [kept('beach.jpg')] }]);
    expect(pc.bridge.uploadFile).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(pc.bridge.dropFile.mock.calls).toEqual([['beach.jpg']]));
  });

  const startWithFiles = async (pc: Phone) => {
    await show(pc);
    await add(within(document.body));
    fireEvent.change(screen.getByLabelText('Goal'), { target: { value: 'Fix this screen' } });
    const start = () => screen.getByRole('button', { name: 'Start' }) as HTMLButtonElement;
    await waitFor(() => expect(start().disabled).toBe(false));
    return async () => { await act(async () => { fireEvent.click(start()); }); await settle(); };
  };
  const cancel = async () => { await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel' })); }); await settle(); };

  it('has the computer drop what was uploaded for a start that was cancelled', async () => {
    const pc = phone({ names: ['beach.jpg', 'spec.pdf'], start: { projects: ['/p/site'], begun: false } });
    const start = await startWithFiles(pc);
    pc.bridge.uploadFile.mockImplementationOnce(async (id) => ok(kept(id))).mockImplementationOnce(() => new Promise(() => undefined));
    await start();
    await cancel();
    expect(pc.of('sessions.removeAttachments').map((c) => c.params)).toEqual([{ id: 's1', workspace: '/p/site' }]);
    expect(names()).toEqual(['beach.jpg', 'spec.pdf']);
  });

  it('asks for nothing to be dropped once a goal may have reached the computer', async () => {
    const pc = phone({ start: { projects: ['/p/site'], begun: false } });
    pc.answers['plans.converseStart'] = [{ lost: 'not-made', error: 'The computer is not connected.' }];
    const start = await startWithFiles(pc);
    await start();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Nothing was started.'));
    await add(within(document.body));
    pc.bridge.uploadFile.mockImplementationOnce(() => new Promise(() => undefined));
    await start();
    await cancel();
    expect(pc.of('sessions.removeAttachments')).toEqual([]);
  });

  const openTask = async () => {
    fireEvent.click(screen.getByRole('tab', { name: /^Plan/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Parse the config/ }));
    await settle(20);
    await waitFor(() => expect(document.querySelector('.task-log-container')).toBeTruthy());
    return within(document.querySelector<HTMLElement>('.task-log-container')!);
  };

  it('sends a running task a message with a file, and gives both back when the computer is too old for it', async () => {
    const pc = phone({ status: 'in_progress' });
    pc.answers['plans.taskMessage'] = [{ status: 403, body: '{"error":"The computer does not take that from a phone."}' }];
    await show(pc);
    const task = await openTask();
    await add(task);
    write('use this', task);
    await act(async () => { fireEvent.click(task.getByRole('button', { name: 'Send' })); });
    await waitFor(() => expect(task.getByText(/Update Ordewell on the computer/)).toBeTruthy());
    expect(names()).toEqual(['beach.jpg']);
    expect((task.getByRole('textbox') as HTMLTextAreaElement).value).toBe('use this');
    await act(async () => { fireEvent.click(task.getByRole('button', { name: 'Send' })); });
    await waitFor(() => expect(pc.of('plans.taskMessage')).toHaveLength(2));
    expect(pc.of('plans.taskMessage')[1]).toMatchObject({ params: { sessionId: 's1', taskId: 't1' }, body: { message: 'use this', attachments: [kept('beach.jpg')] } });
    expect(pc.bridge.uploadFile).toHaveBeenCalledTimes(1);
    expect(names()).toEqual([]);
  });

  it('says why a task message with too many files cannot be sent', async () => {
    const pc = phone({ status: 'in_progress', names: Array.from({ length: 10 }, (_, i) => `${i}.jpg`) });
    let refuse: (answer: PhoneCallAnswer) => void = () => undefined;
    await show(pc);
    const task = await openTask();
    const call = pc.bridge.call.getMockImplementation()!;
    pc.bridge.call.mockImplementation((route, params, body) => (route === 'plans.taskMessage' ? new Promise((resolve) => { refuse = resolve; }) : call(route, params, body)));
    await add(task);
    await act(async () => { fireEvent.click(task.getByRole('button', { name: 'Send' })); });
    await settle();
    pc.bridge.pickFiles.mockResolvedValueOnce([{ id: 'late.jpg', name: 'late.jpg' }]);
    await add(task);
    // The ten come back beside the one added since.
    await act(async () => { refuse({ status: 400, body: '{"error":"Not now.","code":"refused"}' }); });
    await waitFor(() => expect(names()).toHaveLength(11));
    expect((task.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(true);
    expect(task.getByText('A message takes at most 10 files: remove 1 to send.')).toBeTruthy();
    await act(async () => { fireEvent.click(task.getByRole('button', { name: 'Remove late.jpg' })); });
    expect(task.queryByText(/A message takes at most/)).toBeNull();
  });

  it('offers no files to a task that is not running', async () => {
    await show(phone({ status: 'completed' }));
    const task = await openTask();
    expect(task.queryByRole('button', { name: 'Add photos or files' })).toBeNull();
  });

  // Files sent only to a task are under no planner message, where the button otherwise is.
  it('removes them from a task\'s log too, under the message that named files to it', async () => {
    const pc = phone({ status: 'in_progress' });
    const message = 'use this\n\nAttached files, on disk for you to read:\n- beach.jpg (image): /p/site/.ordewell/s/attachments/a.jpg';
    pc.answers['sessions.taskLogAttempt'] = [ok({ events: [{ type: 'turn_start', message }] })];
    pc.bridge.ask.mockResolvedValueOnce(null).mockResolvedValueOnce('remove');
    await show(pc);
    const task = await openTask();
    const remove = () => task.getByRole('button', { name: 'Remove attachments' });
    await act(async () => { fireEvent.click(remove()); });
    await settle();
    expect(pc.of('sessions.removeAttachments')).toEqual([]);
    await act(async () => { fireEvent.click(remove()); });
    await settle();
    expect(pc.of('sessions.removeAttachments').map((c) => c.params)).toEqual([{ id: 's1', workspace: '/p/site' }]);
    expect(task.queryByRole('button', { name: 'Remove attachments' })).toBeNull();
  });

  it('does not offer to remove them again after another tab, or on the task opened again', async () => {
    const pc = phone({ status: 'in_progress' });
    const message = 'use this\n\nAttached files, on disk for you to read:\n- beach.jpg (image): /p/site/.ordewell/s/attachments/a.jpg';
    pc.answers['sessions.taskLogAttempt'] = [ok({ events: [{ type: 'turn_start', message }] })];
    pc.bridge.ask.mockResolvedValueOnce('remove');
    await show(pc);
    const task = await openTask();
    await act(async () => { fireEvent.click(task.getByRole('button', { name: 'Remove attachments' })); });
    await settle();
    const tab = async (name: string) => { await act(async () => { fireEvent.click(screen.getByRole('tab', { name })); }); await settle(); };
    const offered = () => document.querySelector('.task-log-container') !== null
      && within(document.querySelector<HTMLElement>('.task-log-container')!).queryByRole('button', { name: 'Remove attachments' }) !== null;
    await tab('Details');
    await tab('Log');
    await waitFor(() => expect(screen.getByText(/Attached files, on disk/)).toBeTruthy());
    expect(offered()).toBe(false);
    await act(async () => { pc.navigation.goBack(); });
    await settle();
    expect(document.querySelector('.task-log-container')).toBeNull();
    await openTask();
    await waitFor(() => expect(screen.getByText(/Attached files, on disk/)).toBeTruthy());
    expect(offered()).toBe(false);
  });

  it('says on the task screen why its attachments were not removed, and keeps the button', async () => {
    const pc = phone({ status: 'in_progress' });
    pc.answers['sessions.taskLogAttempt'] = [ok({ events: [{ type: 'turn_start', message: 'Attached files, on disk for you to read:\n- a.pdf (PDF): /p/a.pdf' }] })];
    pc.answers['sessions.removeAttachments'] = [{ status: 409, body: '{"error":"Wait for the planner to finish, then remove attachments."}' }];
    pc.bridge.ask.mockResolvedValueOnce('remove');
    await show(pc);
    const task = await openTask();
    await act(async () => { fireEvent.click(task.getByRole('button', { name: 'Remove attachments' })); });
    await waitFor(() => expect(task.getByRole('alert').textContent).toContain('Wait for the planner to finish'));
    expect(task.getByRole('button', { name: 'Remove attachments' })).toBeTruthy();
  });

  it('removes the attachments of a session once the person said yes', async () => {
    const pc = phone({ history: [{ role: 'user', content: 'look', timestamp: '2026-01-01T00:00:00Z', attachments: [kept('beach.jpg')] }] });
    pc.bridge.ask.mockResolvedValueOnce('remove');
    await show(pc);
    await act(async () => { fireEvent.click(chat().getByRole('button', { name: 'Remove attachments' })); });
    await settle();
    expect(pc.bridge.ask).toHaveBeenCalledTimes(1);
    expect(pc.of('sessions.removeAttachments').map((c) => c.params)).toEqual([{ id: 's1', workspace: '/p/site' }]);
  });
});
