import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createTask, rememberDelegationBudget, RUN_SETTINGS_DEFAULTS } from '@ordewell/core';
import type { PhoneBridge, PhoneCallAnswer, PhoneSessionStart } from '../bridge';
import { PhoneNavigation } from '../navigation';
import { PhoneRoot } from '../PhoneRoot';
import { PhoneTransport } from '../phoneTransport';
import { projectNames } from '../StartScreen';

/*
 * A new session and a session's settings on the phone, over the bridge the app
 * answers, with a computer that takes each session id once.
 */

const ok = (data: unknown): PhoneCallAnswer => ({ status: 200, body: JSON.stringify(data) });
const refused = (status: number, error: string, code?: string): PhoneCallAnswer => ({ status, body: JSON.stringify({ error, ...(code ? { code } : {}) }) });
const CLAUDE = { modelId: 'opus', modelLabel: 'Opus', variants: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }] };
const CODEX = { modelId: 'gpt', modelLabel: 'GPT', variants: [] };

type Asked = { route: string; params?: Record<string, string>; body?: Record<string, unknown> };

function computer(start: PhoneSessionStart['start'] | null = { projects: ['/p/site', '/p/app'], begun: false }, connected = true) {
  const asked: Asked[] = [];
  const held = {
    planner: { aiProvider: 'claude-code', orchestratorModel: 'opus', plannerThinkingEffort: 'high' },
    on: ['claude-code'] as string[], autonomousMode: false, maxParallel: 3, run: { ...RUN_SETTINGS_DEFAULTS },
    // Absent, as from a computer whose Ordewell is older than the field.
    /** The note on subplanners this computer still owes, and the runners it is about (ADR-0055 D22). */
    perToken: [] as string[], owesNote: true,
    delegationOffered: undefined as boolean | undefined, delegationPending: undefined as boolean | undefined,
    task: { ...createTask({ id: 't1', order: 1, title: 'Parse the config', assignedRunner: 'claude-code' }), assignedModel: { modelId: 'opus', modelLabel: 'Opus' } as { modelId: string; modelLabel: string } | undefined, status: 'pending' as string, subtasks: [] },
  };
  /** The sessions the computer has, by id. */
  const sessions = new Map<string, string>();
  if (!start) sessions.set('s1', 'Ship it');
  const settings = () => ({ ...held.planner, autonomousMode: held.autonomousMode, maxParallel: held.maxParallel, run: held.run, delegationOffered: held.delegationOffered, delegationPending: held.delegationPending });
  const runner = (id: string, name: string) => ({ id, name, enabled: held.on.includes(id), auth: { state: 'signed-in' }, readiness: { kind: 'ready' }, ...(held.perToken.includes(id) ? { perToken: true } : {}) });
  const plan = () => ({ tasks: start ? [] : [held.task], generatedAt: '', lastUpdated: '', status: 'approved', runners: ['claude-code'], conversationHistory: [] });
  const loaded = (id: string) => ok({ ok: true, goal: sessions.get(id), plan: plan(), run: { tasks: start ? [] : [held.task], runMerge: null, handoff: null, mergeResult: null, escalations: [] } });
  /** Answers the test puts in place of the computer's own, one each. */
  const instead: Partial<Record<string, (() => Promise<PhoneCallAnswer> | PhoneCallAnswer)[]>> = {};
  const streams = new Map<number, true>();
  const greet = (stream: number): void => {
    transport.events.frame(stream, JSON.stringify({ type: 'connected', sessionId: 's1' }));
    if (sessions.has('s1')) transport.events.frame(stream, JSON.stringify({ type: 'run_snapshot', sessionId: 's1', view: { tasks: start ? [] : [held.task], runMerge: null, handoff: null, mergeResult: null, escalations: [] }, stream: 'd1', seq: 0 }));
  };
  const answer = async (route: string, params: Record<string, string> | undefined, body: Record<string, unknown>): Promise<PhoneCallAnswer> => {
    switch (route) {
      case 'settings.get': return ok(settings());
      case 'settings.update': {
        const env = body.env as Record<string, string> | undefined;
        if (env?.AI_PROVIDER) held.planner = { aiProvider: env.AI_PROVIDER, orchestratorModel: env.AI_PROVIDER === 'codex' ? 'gpt' : 'opus', plannerThinkingEffort: '' };
        if (typeof body.orchestratorModel === 'string') held.planner.orchestratorModel = body.orchestratorModel;
        if (typeof body.plannerThinkingEffort === 'string') held.planner.plannerThinkingEffort = body.plannerThinkingEffort;
        if (typeof body.autonomousMode === 'boolean') held.autonomousMode = body.autonomousMode;
        if (env?.ORDEWELL_MAX_PARALLEL) held.maxParallel = Number(env.ORDEWELL_MAX_PARALLEL);
        Object.assign(held.run, rememberDelegationBudget((body.run ?? {}) as Partial<typeof held.run>));
        return ok(settings());
      }
      case 'runners.list': return ok({ runners: [runner('claude-code', 'Claude Code'), runner('codex', 'Codex')] });
      case 'settings.subplannerNote': { const show = held.owesNote; held.owesNote = false; return ok({ show }); }
      case 'runners.judgePick': return ok({ ok: true });
      case 'runners.setEnabled': {
        const { id = '' } = params ?? {};
        held.on = body.enabled ? [...held.on, id] : held.on.filter((one) => one !== id);
        return ok({ ok: true });
      }
      case 'models.list': return ok({ models: [], modelsByRunner: { 'claude-code': [CLAUDE], codex: [CODEX] }, orchestratorModels: [], orchestratorModel: held.planner.orchestratorModel, providers: [] });
      case 'plans.converseStart':
        if (sessions.has('s1')) return refused(409, 'Session "s1" is saved already.', 'session_exists');
        sessions.set('s1', String(body.goal));
        return ok({ plan: plan() });
      case 'plans.cardEdit':
        if (body.kind === 'runner') held.task = { ...held.task, assignedRunner: String(body.runner), assignedModel: { modelId: 'gpt', modelLabel: 'GPT' } };
        if (body.kind === 'model') held.task = { ...held.task, assignedModel: body.assignment as { modelId: string; modelLabel: string } };
        return ok({ ok: true });
      case 'sessions.load': return sessions.has(params?.id ?? '') ? loaded(params!.id!) : refused(404, 'Session not found', 'session_not_found');
      case 'sessions.get': return sessions.has(params?.id ?? '') ? ok({ meta: { goal: sessions.get(params!.id!) } }) : refused(404, 'Session not found', 'session_not_found');
      case 'skills.list': return ok({ skills: [] });
      case 'workspaces.isolationPreview': return ok({ preview: { status: 'ready', repos: [], shared: [] } });
      default: return ok({ ok: true });
    }
  };
  const bridge = {
    ready: vi.fn(),
    call: vi.fn<PhoneBridge['call']>(async (route, params, body) => {
      const json = body === undefined ? undefined : JSON.parse(body) as Record<string, unknown>;
      asked.push({ route, params, ...(json ? { body: json } : {}) });
      const next = instead[route]?.shift();
      return next ? next() : answer(route, params, json ?? {});
    }),
    follow: vi.fn<PhoneBridge['follow']>(async (stream) => { streams.set(stream, true); greet(stream); }),
    unfollow: vi.fn<PhoneBridge['unfollow']>(async (stream) => { streams.delete(stream); }),
    ask: vi.fn<PhoneBridge['ask']>(async () => null),
    openLink: vi.fn<PhoneBridge['openLink']>(async () => undefined),
    screen: vi.fn<PhoneBridge['screen']>(async () => undefined),
    project: vi.fn<PhoneBridge['project']>(async () => undefined),
    started: vi.fn<PhoneBridge['started']>(async () => undefined),
    drafts: vi.fn<PhoneBridge['drafts']>(async () => undefined),
    pickFiles: vi.fn<PhoneBridge['pickFiles']>(async () => []),
    pasteFile: vi.fn<PhoneBridge['pasteFile']>(),
    takeFile: vi.fn<PhoneBridge['takeFile']>(),
    uploadFile: vi.fn<PhoneBridge['uploadFile']>(),
    stopFile: vi.fn<PhoneBridge['stopFile']>(async () => undefined),
    dropFile: vi.fn<PhoneBridge['dropFile']>(async () => undefined),
    keepFiles: vi.fn<PhoneBridge['keepFiles']>(async () => undefined),
    lookAtFile: vi.fn(async () => null), showFile: vi.fn(async () => undefined),
  } satisfies PhoneBridge;
  const session: PhoneSessionStart = { sessionId: 's1', workspace: start ? start.projects[0]! : '/p/site', connected, scale: 1, ...(start ? { start } : {}) };
  const transport: PhoneTransport = new PhoneTransport(bridge, session);
  const of = (route: string) => asked.filter((a) => a.route === route);
  const listeners = new Set<() => void>();
  const onSettings = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
  const frame = (data: unknown) => { for (const stream of streams.keys()) transport.events.frame(stream, JSON.stringify(data)); };
  const navigation = new PhoneNavigation(bridge);
  return { asked, of, held, sessions, instead, navigation, bridge, transport, session, onSettings, frame, answer, openSettings: () => { for (const l of [...listeners]) l(); } };
}
type Computer = ReturnType<typeof computer>;

const tick = (ms = 0) => act(async () => { await new Promise((resolve) => { setTimeout(resolve, ms); }); });
async function show(pc: Computer): Promise<Computer> {
  render(<PhoneRoot start={pc.session} bridge={pc.bridge} transport={pc.transport} navigation={pc.navigation} onSettings={pc.onSettings} />);
  await tick(5);
  return pc;
}
const goal = (text: string) => fireEvent.change(screen.getByLabelText('Goal'), { target: { value: text } });
const startButton = () => screen.getByRole('button', { name: /^Start/ }) as HTMLButtonElement;
const ready = () => screen.findByRole('button', { name: /^Planner and runners:/ });
const chat = () => screen.findByRole('tab', { name: 'Chat' }, { timeout: 8000 });
const select = (name: string) => screen.getByRole('combobox', { name }) as HTMLSelectElement;
const pick = (label: string, value: string) => fireEvent.change(select(label), { target: { value } });

beforeEach(() => { window.HTMLElement.prototype.scrollIntoView = vi.fn(); });
afterEach(() => { cleanup(); });

describe('a new session', () => {
  it('asks for a goal alone, with the last planner and model said in one line', async () => {
    await show(computer());
    expect((await ready()).textContent).toBe('PlannerOpus');
    expect((select('Project')).selectedOptions[0]?.textContent).toBe('site');
    expect(startButton().disabled).toBe(true);
    goal('  \n ');
    expect(startButton().disabled).toBe(true);
  });

  it('starts in the folder shown and becomes that session, telling the app once', async () => {
    const pc = await show(computer());
    await ready();
    goal(' Ship it ');
    fireEvent.click(startButton());
    await chat();
    expect(pc.of('plans.converseStart')).toEqual([{
      route: 'plans.converseStart', params: { sessionId: 's1', workspace: '/p/site' }, body: { goal: 'Ship it', surface: 'phone', runners: ['claude-code'] },
    }]);
    expect(pc.bridge.started.mock.calls).toEqual([['Ship it']]);
    expect(screen.queryByLabelText('Goal')).toBeNull();
  });

  it('starts once however often Start is tapped', async () => {
    const pc = await show(computer());
    await ready();
    let finish = (_: PhoneCallAnswer): void => undefined;
    pc.instead['plans.converseStart'] = [() => new Promise((resolve) => { finish = resolve; })];
    goal('Ship it');
    const button = startButton();
    fireEvent.click(button);
    fireEvent.click(button);
    await tick();
    fireEvent.click(button);
    expect(button.disabled).toBe(true);
    expect(button.textContent).toBe('Starting…');
    await act(async () => { finish(await pc.answer('plans.converseStart', {}, { goal: 'Ship it' })); });
    await chat();
    expect(pc.of('plans.converseStart')).toHaveLength(1);
  });

  it('shows the session as soon as its first turn begins, not once it ends', async () => {
    const pc = await show(computer());
    await ready();
    pc.instead['plans.converseStart'] = [() => new Promise(() => undefined)];
    goal('Ship it');
    fireEvent.click(startButton());
    await tick();
    act(() => { pc.frame({ type: 'planner_turn_started', sessionId: 's1', turnId: 'x', prompt: 'Ship it', stream: 'd1', seq: 1 }); });
    await chat();
    expect(pc.bridge.started).toHaveBeenCalledTimes(1);
  });

  it('follows a session whose answer the connection cut off, and never sends the goal again', async () => {
    const pc = await show(computer());
    await ready();
    pc.instead['plans.converseStart'] = [() => {
      // The computer took it; the phone did not hear.
      pc.sessions.set('s1', 'Ship it');
      pc.transport.events.status(false);
      return { lost: 'unanswered', error: 'The connection ended.' };
    }];
    goal('Ship it');
    fireEvent.click(startButton());
    await tick(10);
    expect(startButton().disabled).toBe(true);
    expect(screen.getByRole('status').textContent).toMatch(/Waiting for the computer/);
    act(() => { pc.transport.events.status(true); });
    await chat();
    expect(pc.of('plans.converseStart')).toHaveLength(1);
    expect(pc.of('plans.converseMessage')).toHaveLength(0);
  });

  it('says nothing was started when the computer never had it, keeps the goal, and lets it be started then', async () => {
    const pc = await show(computer());
    await ready();
    pc.instead['plans.converseStart'] = [() => ({ lost: 'not-made', error: 'The computer is not connected.' })];
    goal('Ship it');
    fireEvent.click(startButton());
    expect((await screen.findByRole('alert')).textContent).toBe('The computer is not connected. Nothing was started.');
    expect((screen.getByLabelText('Goal') as HTMLTextAreaElement).value).toBe('Ship it');
    await waitFor(() => expect(startButton().disabled).toBe(false));
    fireEvent.click(startButton());
    await chat();
    expect(pc.of('plans.converseStart').map(({ params }) => params?.sessionId)).toEqual(['s1', 's1']);
    // The goal is in the conversation once, and not left in the composer.
    expect((screen.getByRole('textbox', { name: /message/i }) as HTMLTextAreaElement).value).toBe('');
  });

  it('does not say nothing was started while the computer may still be starting it, and looks again on Start', async () => {
    const pc = await show(computer());
    await ready();
    pc.instead['plans.converseStart'] = [() => ({ lost: 'unanswered', error: 'The connection ended.' })];
    goal('Ship it');
    vi.useFakeTimers();
    try {
      fireEvent.click(startButton());
      await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    } finally {
      vi.useRealTimers();
    }
    expect(screen.getByRole('alert').textContent).toMatch(/has not said whether this started/);
    // It was: the same id is refused a second time, and the session shown.
    pc.sessions.set('s1', 'Ship it');
    fireEvent.click(startButton());
    await chat();
    expect(pc.of('plans.converseStart').map(({ params }) => params?.sessionId)).toEqual(['s1', 's1']);
  });

  it('opens the session when the computer says it has it already', async () => {
    const pc = computer();
    await show(pc);
    await ready();
    pc.sessions.set('s1', 'Ship it');
    goal('Ship it');
    fireEvent.click(startButton());
    await chat();
    expect(pc.of('plans.converseStart')).toHaveLength(1);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says why the computer refused, and stays', async () => {
    const pc = await show(computer());
    await ready();
    pc.instead['plans.converseStart'] = [() => refused(403, 'Refused: a phone may start a session only in a folder this computer already has sessions in.')];
    goal('Ship it');
    fireEvent.click(startButton());
    expect((await screen.findByRole('alert')).textContent).toMatch(/only in a folder this computer already has/);
    expect(pc.bridge.started).not.toHaveBeenCalled();
  });

  it('looks for the session first when iOS ended the page after the start was sent', async () => {
    const pc = computer({ projects: ['/p/site'], begun: true });
    pc.sessions.set('s1', 'Ship it');
    await show(pc);
    await chat();
    expect(pc.of('plans.converseStart')).toHaveLength(0);
  });

  it('gives the app a goal not started yet, finds it on the next page, and lets go of it once it is started', async () => {
    const pc = await show(computer());
    goal('Half a goal');
    const kept = pc.bridge.drafts.mock.lastCall![0];
    cleanup();

    const next = computer();
    next.session.drafts = kept;
    await show(next);
    expect((screen.getByLabelText('Goal') as HTMLTextAreaElement).value).toBe('Half a goal');
    await ready();
    await act(async () => { fireEvent.click(startButton()); });
    await chat();
    expect(next.bridge.started).toHaveBeenCalled();
    expect(next.bridge.drafts.mock.lastCall).toEqual(['']);
    expect((screen.getByRole('textbox', { name: /message/i }) as HTMLTextAreaElement).value).toBe('');
  });

  it('keeps the goal for the next page while the computer has not said it started, and sends nothing there by itself', async () => {
    const pc = await show(computer());
    await ready();
    pc.instead['plans.converseStart'] = [() => new Promise(() => undefined)];
    goal('Ship it');
    await act(async () => { fireEvent.click(startButton()); });
    const kept = pc.bridge.drafts.mock.lastCall![0];
    cleanup();

    // The app ended that page as its screen was left, and the start never reached the computer.
    const next = computer({ projects: ['/p/site', '/p/app'], begun: true });
    next.session.drafts = kept;
    await show(next);
    await ready();
    expect((screen.getByLabelText('Goal') as HTMLTextAreaElement).value).toBe('Ship it');
    expect(next.of('plans.converseStart')).toHaveLength(0);
  });

  it.each([
    ['says it may have started, where no answer said otherwise', undefined, /may have started/],
    ['says nothing of it, where the computer refused it', () => refused(400, 'No planner is ready.'), null],
  ])('a later screen with an id of its own %s', async (_what, answer, said) => {
    const pc = await show(computer());
    await ready();
    pc.instead['plans.converseStart'] = [answer ?? (() => new Promise(() => undefined))];
    goal('Ship it');
    await act(async () => { fireEvent.click(startButton()); });
    await tick(5);
    const kept = pc.bridge.drafts.mock.lastCall![0];
    cleanup();

    const next = computer();
    next.session.sessionId = 's2';
    next.session.drafts = kept;
    await show(next);
    await ready();
    expect((screen.getByLabelText('Goal') as HTMLTextAreaElement).value).toBe('Ship it');
    if (said) expect(screen.getByRole('alert').textContent).toMatch(said);
    else expect(screen.queryByRole('alert')).toBeNull();
    expect(next.of('plans.converseStart')).toHaveLength(0);
  });

  it('lets go of the goal before it tells the app, once a later page finds that it did start', async () => {
    const pc = await show(computer());
    goal('Ship it');
    const kept = pc.bridge.drafts.mock.lastCall![0];
    cleanup();

    const next = computer({ projects: ['/p/site'], begun: true });
    next.session.drafts = kept;
    next.sessions.set('s1', 'Ship it');
    await show(next);
    await chat();
    // The app moves what the page writes to the session's place once told, so a later word would miss the start screen's.
    expect(next.bridge.drafts.mock.lastCall).toEqual(['']);
    expect(Math.max(...next.bridge.drafts.mock.invocationCallOrder)).toBeLessThan(next.bridge.started.mock.invocationCallOrder[0]!);
  });

  it('keeps the goal of a start the computer refused', async () => {
    const pc = await show(computer());
    pc.instead['plans.converseStart'] = [() => refused(400, 'No planner is ready.')];
    goal('Ship it');
    const kept = pc.bridge.drafts.mock.lastCall![0];
    await ready();
    await act(async () => { fireEvent.click(startButton()); });
    await waitFor(() => expect(startButton().disabled).toBe(false));
    expect(pc.bridge.drafts.mock.lastCall).toEqual([kept]);
  });

  it('moves to another project only once the app has, keeping the goal', async () => {
    const pc = await show(computer());
    await ready();
    goal('Ship it');
    pc.bridge.project.mockRejectedValueOnce(new Error('refused'));
    await act(async () => { pick('Project', '/p/app'); });
    expect((select('Project')).value).toBe('/p/site');
    await act(async () => { pick('Project', '/p/app'); });
    await ready();
    fireEvent.click(startButton());
    await chat();
    expect(pc.of('plans.converseStart')[0]).toMatchObject({ params: { workspace: '/p/app' }, body: { goal: 'Ship it' } });
  });

  it('starts with another planner and runner when they are chosen, and changes no default', async () => {
    const pc = await show(computer());
    fireEvent.click(await ready());
    await act(async () => { pick('Plans with', 'codex'); });
    await waitFor(() => expect((select('Plans with')).disabled).toBe(false));
    await act(async () => { fireEvent.click(screen.getByRole('switch', { name: 'Codex' })); });
    await waitFor(() => expect((screen.getByRole('switch', { name: 'Codex' }) as HTMLInputElement).checked).toBe(true));
    expect(screen.queryByText('Autonomy')).toBeNull();
    expect(pc.bridge.screen.mock.lastCall?.[0]).toBe('Planner and runners');
    act(() => pc.navigation.goBack());
    expect(pc.bridge.screen.mock.lastCall?.[0]).toBe(undefined);
    expect((await ready()).textContent).toMatch(/Codex|gpt/i);
    goal('Ship it');
    fireEvent.click(startButton());
    await chat();
    expect(pc.of('plans.converseStart')[0]?.body).toMatchObject({ planner: { provider: 'codex' }, enabledRunners: ['claude-code', 'codex'] });
    expect(pc.of('settings.update')).toEqual([]);
    expect(pc.of('runners.setEnabled')).toEqual([]);
  });

  it('is not offered without the connection, or before the planner is known', async () => {
    const pc = await show(computer(undefined, false));
    goal('Ship it');
    expect(startButton().disabled).toBe(true);
    act(() => { pc.transport.events.status(true); });
  });

  it('names two projects of one name by the folder they are in', () => {
    expect(projectNames(['/home/a/site', '/home/b/site', 'C:\\work\\api', '/'])).toEqual(['site (a)', 'site (b)', 'api', '/']);
  });
});

describe('the settings of a session', () => {
  async function settings(): Promise<Computer> {
    const pc = await show(computer(null));
    await chat();
    act(() => pc.openSettings());
    await screen.findByRole('combobox', { name: 'Model' });
    await screen.findByRole('group', { name: 'Autonomy' });
    return pc;
  }
  const button = (name: string) => screen.getByRole('button', { name });
  const update = (pc: Computer) => pc.of('settings.update').map(({ body }) => body);

  it('changes the planner, its model and effort for this session', async () => {
    const pc = await settings();
    await act(async () => { pick('Thinking effort', 'low'); });
    await waitFor(() => expect(update(pc)).toEqual([{ env: { AI_PROVIDER: 'claude-code' }, orchestratorModel: 'opus', plannerThinkingEffort: 'low', workspace: '/p/site', sessionId: 's1' }]));
    await waitFor(() => expect((select('Plans with')).disabled).toBe(false));
    await act(async () => { pick('Plans with', 'codex'); });
    await waitFor(() => expect((select('Model')).value).toBe('gpt'));
    expect(update(pc)[1]).toEqual({ env: { AI_PROVIDER: 'codex' }, workspace: '/p/site', sessionId: 's1' });
  });

  it('switches a runner, and puts it back with the reason when the computer refuses', async () => {
    const pc = await settings();
    const codex = () => screen.getByRole('switch', { name: 'Codex' }) as HTMLInputElement;
    await act(async () => { fireEvent.click(codex()); });
    await waitFor(() => expect(codex().disabled).toBe(false));
    expect(codex().checked).toBe(true);
    expect(pc.of('runners.setEnabled')[0]).toMatchObject({ params: { id: 'codex' }, body: { enabled: true, sessionId: 's1' } });
    pc.instead['runners.setEnabled'] = [() => refused(409, 'Codex is signed out.', 'runner_not_ready')];
    await act(async () => { fireEvent.click(codex()); });
    await waitFor(() => expect(codex().checked).toBe(true));
    expect((await screen.findByRole('alert')).textContent).toContain('Codex is signed out.');
  });

  it('offers no switch-off for the only runner on', async () => {
    await settings();
    const claude = () => screen.getByRole('switch', { name: 'Claude Code' }) as HTMLInputElement;
    expect(claude().disabled).toBe(true);
    expect(screen.getByRole('region', { name: 'Runners' }).textContent).toContain('The only runner on: switch another on first.');

    await act(async () => { fireEvent.click(screen.getByRole('switch', { name: 'Codex' })); });

    await waitFor(() => expect(claude().disabled).toBe(false));
  });

  it.each([
    ['Full', () => fireEvent.click(screen.getByRole('button', { name: 'Full' })), { autonomousMode: true }],
    ['Merge at gates', () => fireEvent.click(screen.getByRole('switch', { name: 'Merge at gates automatically' })), { run: { mergeAtGatesAutomatically: true } }],
    ['Autorun', () => fireEvent.click(screen.getByRole('switch', { name: 'Autorun' })), { run: { autorun: true } }],
    ['Act', () => fireEvent.click(screen.getByRole('button', { name: 'Act' })), { run: { supervisorLevel: 'act' } }],
  ])('asks once before %s, changes nothing on a no, and saves it on a yes', async (_what, press, saved) => {
    const pc = await settings();
    await act(async () => { press(); });
    await waitFor(() => expect(pc.bridge.ask).toHaveBeenCalledTimes(1));
    await waitFor(() => expect((screen.getByRole('switch', { name: 'Autorun' }) as HTMLInputElement).disabled).toBe(false));
    expect(update(pc)).toEqual([]);

    pc.bridge.ask.mockResolvedValueOnce('accept');
    await act(async () => { press(); });
    await waitFor(() => expect(update(pc)).toEqual([{ ...saved, workspace: '/p/site', sessionId: 's1' }]));
    expect(pc.bridge.ask).toHaveBeenCalledTimes(2);
  });

  it('asks nothing before a choice that has Ordewell do less, or a number', async () => {
    const pc = computer(null);
    pc.held.autonomousMode = true;
    pc.held.run.autorun = true;
    await show(pc);
    await chat();
    act(() => pc.openSettings());
    await screen.findByRole('group', { name: 'Autonomy' });
    const idle = () => waitFor(() => expect((screen.getByRole('switch', { name: 'Autorun' }) as HTMLInputElement).disabled).toBe(false));
    await act(async () => { fireEvent.click(button('Guarded')); });
    await idle();
    await act(async () => { fireEvent.click(screen.getByRole('switch', { name: 'Autorun' })); });
    await idle();
    await act(async () => { fireEvent.click(button('Parallel tasks: one more')); });
    await idle();
    expect(update(pc)).toEqual([
      { autonomousMode: false, workspace: '/p/site', sessionId: 's1' },
      { run: { autorun: false }, workspace: '/p/site', sessionId: 's1' },
      { env: { ORDEWELL_MAX_PARALLEL: '4' }, workspace: '/p/site', sessionId: 's1' },
    ]);
    expect(pc.bridge.ask).not.toHaveBeenCalled();
  });

  it('holds every control while the computer is away, and says so', async () => {
    const pc = await settings();
    act(() => { pc.transport.events.status(false); });
    expect(screen.getByText('You can change these once the computer is connected.')).toBeTruthy();
    for (const control of [...screen.getAllByRole('combobox'), ...screen.getAllByRole('switch')]) expect((control as HTMLInputElement).disabled).toBe(true);
    act(() => { pc.transport.events.status(true); });
    expect((select('Plans with')).disabled).toBe(false);
  });

  it('goes back to the session it covered', async () => {
    const pc = await settings();
    expect(pc.bridge.screen.mock.lastCall?.[0]).toBe('Settings');
    act(() => pc.navigation.goBack());
    expect(pc.bridge.screen.mock.lastCall?.[0]).toBe(undefined);
    expect(screen.queryByRole('heading', { name: 'Session settings' })).toBeNull();
    expect(screen.getByRole('tab', { name: 'Chat' })).toBeTruthy();
  });
});

describe('the subplanners of a session', () => {
  async function settings(over: Partial<Computer['held']['run']> = {}, offered: 'offered' | 'refused' | 'unknown' = 'offered'): Promise<Computer> {
    const pc = computer(null);
    Object.assign(pc.held.run, over);
    pc.held.delegationOffered = offered === 'unknown' ? undefined : offered === 'offered';
    await show(pc);
    await chat();
    act(() => pc.openSettings());
    await screen.findByRole('group', { name: 'Autonomy' });
    return pc;
  }
  const toggle = () => screen.getByRole('switch', { name: /^Subplanners/ }) as HTMLInputElement;

  it.each(['unknown', 'refused'] as const)('are not shown for a computer whose offer is %s', async (offered) => {
    await settings({}, offered);
    expect(screen.queryByRole('switch', { name: /Subplanners/ })).toBeNull();
  });

  it('are on by default with their limit, and say what they do', async () => {
    await settings();
    expect(toggle().checked).toBe(true);
    expect(screen.getByRole('group', { name: 'Limit for each subplanner' }).textContent).toContain('200M tokens');
    const section = screen.getByRole('region', { name: 'Subplanners' });
    expect(section.textContent).toContain('A plan\'s task may be handed to a subplanner, which plans and runs a child plan of its own.');
    expect(section.textContent).not.toContain('Experimental');
    expect(section.textContent).not.toContain('billed per token');
  });

  it('say once, beside the switch a person turns on, that an agent may be billed per token, and keep one sentence of it', async () => {
    const pc = computer(null);
    Object.assign(pc.held, { delegationOffered: true, perToken: ['codex'] });
    await show(pc);
    await chat();
    act(() => pc.openSettings());
    await act(async () => { fireEvent.click(await screen.findByRole('switch', { name: /^Codex/ })); });
    const note = await screen.findByRole('status', { name: 'Subplanners are on' });
    expect(note.closest('section[aria-label="Runners"]')).not.toBeNull();
    expect(note.textContent).toContain('Codex may be billed per token. Each one stops and asks you at 200M tokens.');
    // The chat behind this screen asks too, and is told it has been shown.
    expect(pc.of('settings.subplannerNote')[0]?.body).toEqual({ runners: ['codex'] });
    expect(screen.getAllByRole('status', { name: 'Subplanners are on' })).toHaveLength(1);
    await waitFor(() => expect(screen.getByRole('region', { name: 'Subplanners' }).textContent).toContain('Codex may be billed per token.'));
    await act(async () => { fireEvent.click(within(note).getByRole('button', { name: 'OK' })); });
    expect(screen.queryByRole('status', { name: 'Subplanners are on' })).toBeNull();
  });

  const limit = () => screen.getByRole('group', { name: 'Limit for each subplanner' });
  const box = () => screen.getByRole('textbox', { name: 'Limit for each subplanner' }) as HTMLInputElement;
  const update = (pc: Computer) => pc.of('settings.update').map(({ body }) => body);
  const sent = (pc: Computer) => update(pc).map((body) => body?.run);
  const idle = () => waitFor(() => expect(toggle().disabled).toBe(false));
  const press = async (name: string) => { await act(async () => { fireEvent.click(within(limit()).getByRole('button', { name })); }); };
  const ON = { delegationTokens: 40_000_000, delegationBudget: 40_000_000 };

  it('turn on with one tap and the shared question, at 200 million, and stay off on a no', async () => {
    const pc = await settings({ delegationTokens: 0 });
    await act(async () => { fireEvent.click(toggle()); });
    await idle();
    expect(pc.bridge.ask.mock.calls[0]?.[0]).toBe('Turn Subplanners on?');
    expect(pc.bridge.ask.mock.calls[0]?.[1]).toContain("Limit for each subplanner: 200M tokens. Covers it and everything it starts. When it's reached, work pauses and Ordewell asks you.");
    expect(update(pc)).toEqual([]);
    expect(toggle().checked).toBe(false);

    pc.bridge.ask.mockResolvedValueOnce('accept');
    await act(async () => { fireEvent.click(toggle()); });
    await waitFor(() => expect(toggle().checked).toBe(true));
    expect(update(pc)).toEqual([{ run: { delegationTokens: 200_000_000 }, workspace: '/p/site', sessionId: 's1' }]);
    expect(limit().textContent).toContain('Limit for each subplanner: 200M tokens');
  });

  it('turn back on with the number a person kept, never a higher one', async () => {
    const pc = await settings({ delegationTokens: 0, delegationBudget: 10_000_000 });
    pc.bridge.ask.mockResolvedValueOnce('accept');
    await act(async () => { fireEvent.click(toggle()); });
    await waitFor(() => expect(sent(pc)).toEqual([{ delegationTokens: 10_000_000 }]));
  });

  it('take a new limit after Change, refuse one under 3 million beside the box, and warn under 30', async () => {
    const pc = await settings(ON);
    await press('Change');
    expect(box().value).toBe('40');
    expect(box().inputMode).toBe('decimal');
    const type = (text: string) => fireEvent.change(box(), { target: { value: text } });
    const said = () => document.getElementById(box().getAttribute('aria-describedby')!)!.textContent;
    type('2.9');
    expect(box().getAttribute('aria-invalid')).toBe('true');
    expect(said()).toBe('At least 3M tokens: with less, a subplanner cannot plan.');
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    type('lots');
    expect(said()).toBe('A number of millions, such as 200 or 7.5.');
    type('3');
    expect(said()).toBe('Under 30M tokens, a subplanner may stop to ask you before it gets much done.');
    type('45,5');
    await act(async () => { fireEvent.blur(box()); });
    expect(update(pc)).toEqual([]);
    await press('Save');
    await waitFor(() => expect(sent(pc)).toEqual([{ delegationTokens: 45_500_000 }]));
    await waitFor(() => expect(limit().textContent).toContain('45.5M tokens'));
    expect(pc.bridge.ask).not.toHaveBeenCalled();
  });

  it('take No limit with one tap, and say what that can cost', async () => {
    const pc = await settings(ON);
    await press('No limit');
    await waitFor(() => expect(sent(pc)).toEqual([{ delegationUnlimited: true }]));
    expect(pc.bridge.ask).not.toHaveBeenCalled();
    await changedElsewhere(pc, { delegationUnlimited: true });
    await waitFor(() => expect(limit().textContent).toBe('Limit for each subplanner: noneChangeWith a paid API key, this can get expensive.'));
  });

  it('keep the saved limit when the computer does not take the new one', async () => {
    const pc = await settings(ON);
    pc.instead['settings.update'] = [() => refused(500, 'The settings file is read-only.')];
    await press('Change');
    fireEvent.change(box(), { target: { value: '200' } });
    await press('Save');
    await idle();
    expect(limit().textContent).toContain('Limit for each subplanner: 40M tokens');
  });

  it('hold the depth to its limit', async () => {
    const pc = await settings({ ...ON, delegationDepth: 3 });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Maximum depth: one more' })); });
    await idle();
    expect(sent(pc)).toEqual([{ delegationDepth: 4 }]);
    expect((screen.getByRole('button', { name: 'Maximum depth: one more' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('Child plans may open up to 4 levels below your plan, at most 4.')).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: /tasks per/i })).toBeNull();
  });

  /** A change made on the computer, or another device, told to the phone. */
  const changedElsewhere = async (pc: Computer, run: Partial<Computer['held']['run']>) => {
    Object.assign(pc.held.run, run);
    await act(async () => { pc.frame({ type: 'settings_changed' }); });
  };

  it('keep what is being typed when another device changes the number meanwhile', async () => {
    const pc = await settings(ON);
    await press('Change');
    fireEvent.change(box(), { target: { value: '45' } });
    await changedElsewhere(pc, { delegationTokens: 100_000_000 });
    expect(box().value).toBe('45');
    await press('Save');
    await waitFor(() => expect(sent(pc)).toEqual([{ delegationTokens: 45_000_000 }]));
  });

  it('are turned off with no question, the limit kept', async () => {
    const pc = await settings(ON);
    await act(async () => { fireEvent.click(toggle()); });
    await waitFor(() => expect(toggle().checked).toBe(false));
    expect(sent(pc)).toEqual([{ delegationTokens: 0 }]);
    expect(pc.held.run.delegationBudget).toBe(40_000_000);
    expect(screen.queryByRole('group', { name: 'Limit for each subplanner' })).toBeNull();
    expect(pc.bridge.ask).not.toHaveBeenCalled();
  });

  it('say that a change still waits for the next message', async () => {
    const pc = computer(null);
    pc.held.delegationOffered = true;
    pc.held.delegationPending = true;
    await show(pc);
    await chat();
    act(() => pc.openSettings());
    expect((await screen.findByText('Your change applies with your next message.')).getAttribute('role')).toBe('status');
  });
});

describe('a task\'s runner and model', () => {
  async function details(status = 'pending'): Promise<Computer> {
    const pc = computer(null);
    pc.held.task = { ...pc.held.task, status };
    await show(pc);
    await chat();
    fireEvent.click(screen.getByRole('tab', { name: /^Plan/ }));
    fireEvent.click(await screen.findByText('Parse the config'));
    fireEvent.click(await screen.findByRole('tab', { name: 'Details' }));
    return pc;
  }

  it('are changed as Desktop\'s card changes them, the model following its runner', async () => {
    const pc = await details();
    await act(async () => { pick('Runner', 'codex'); });
    await waitFor(() => expect((select('Model')).value).toBe('gpt'));
    expect(pc.of('plans.cardEdit')).toMatchObject([{ params: { sessionId: 's1', taskId: 't1' }, body: { kind: 'runner', runner: 'codex' } }]);
  });

  it('are put back when the computer refuses', async () => {
    const pc = await details();
    pc.instead['plans.cardEdit'] = [() => refused(409, 'The task has started.')];
    await act(async () => { pick('Runner', 'codex'); });
    await waitFor(() => expect((select('Runner')).value).toBe('claude-code'));
    expect((await screen.findByRole('alert')).textContent).toContain('The task has started.');
  });
});
