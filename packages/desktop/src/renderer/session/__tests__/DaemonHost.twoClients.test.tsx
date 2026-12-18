import { act, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { DaemonHost } from '../DaemonHost';
import { fakeDaemon, ok, surfacePlan, surfaceTask } from './fakeDaemon';

/*
 * Two windows on one session of one daemon (ADR-0084 M8): the queue, Stop,
 * plan edits and settings, as each window sends and draws them.
 */
const TASKS = [surfaceTask({ id: 't1', order: 1, title: 'Parse the config' })];
const OUTDATED = 'Not saved: the plan changed since you opened it. Here is the newer plan.';

let hosts: DaemonHost[] = [];
afterEach(() => { for (const host of hosts) host.dispose(); hosts = []; });

const settle = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });

async function twoWindows(answers: Parameters<typeof fakeDaemon>[0] = {}) {
  const daemon = fakeDaemon({ 'sessions.load': () => ok({ ok: true, plan: surfacePlan(TASKS), goal: 'Ship the parser' }), ...answers });
  const open = async () => {
    const host = new DaemonHost('/work/acme', (async () => null) as never, {});
    hosts.push(host);
    await act(() => host.open('s1'));
    return host;
  };
  const a = await open();
  const b = await open();
  // What a socket sends as it connects, after which frames are applied as they come.
  await act(async () => {
    daemon.push('s1', { type: 'connected', sessionId: 's1' }, { type: 'run_snapshot', sessionId: 's1', view: { tasks: TASKS, runMerge: null, handoff: null, mergeResult: null }, stream: 'd1', seq: 0 });
  });
  return { daemon, a, b };
}

type Daemon = Awaited<ReturnType<typeof twoWindows>>['daemon'];
const turnStarts = (daemon: Daemon) => act(async () => { daemon.push('s1', { type: 'planner_turn_started', turnId: 'u1', prompt: 'go' }); });
const type = (host: DaemonHost, text: string) => act(async () => { await host.handle({ type: 'sendMessage', text, typed: true }); });
const queued = (daemon: Daemon) => daemon.calls('plans.queueMessage').map(([, body]) => body as { message: string; client: string });
const waiting = (host: DaemonHost) => host.getSnapshot().state.queue.map(({ text, own }) => [text, own]);

describe('two windows on one session', () => {
  it('queues a message at the daemon, which both draw, each knowing whose it is', async () => {
    const { daemon, a, b } = await twoWindows();
    await turnStarts(daemon);

    await type(a, 'use sqlite');

    const [sent] = queued(daemon);
    expect(sent).toMatchObject({ message: 'use sqlite', surface: 'desktop' });
    await act(async () => { daemon.push('s1', { type: 'planner_queue', sessionId: 's1', queue: [{ id: 'q1', text: 'use sqlite', sender: { client: sent.client } }] }); });
    expect(waiting(a)).toEqual([['use sqlite', true]]);
    expect(waiting(b)).toEqual([['use sqlite', false]]);
  });

  it('lets either window remove it', async () => {
    const { daemon, b } = await twoWindows({ 'plans.unqueueMessage': () => ok({ removed: true, text: 'use sqlite' }) });

    await act(async () => { await b.handle({ type: 'unqueuePrompt', id: 'q1', toComposer: false }); });

    expect(daemon.calls('plans.unqueueMessage')).toEqual([[{ sessionId: 's1', queueId: 'q1' }, undefined]]);
  });

  it('sends now the whole shared queue, the other window\'s message included', async () => {
    const { daemon, b } = await twoWindows({ 'plans.converseMessageNow': () => ok({ plan: surfacePlan(TASKS) }) });
    await turnStarts(daemon);
    await act(async () => { daemon.push('s1', { type: 'planner_queue', sessionId: 's1', queue: [{ id: 'q1', text: 'use sqlite', sender: { client: 'other' } }] }); });

    await act(async () => { await b.handle({ type: 'sendMessageNow', text: '' }); });

    expect(daemon.calls('plans.converseMessageNow').map(([, body]) => body)).toEqual([{ message: '', surface: 'desktop', client: expect.any(String), queued: true }]);
  });

  it('hands the daemon what was typed before its turn was seen, so the other window gets it too', async () => {
    let answer = (): void => undefined;
    const { daemon, a } = await twoWindows({
      'plans.converseMessage': () => new Promise((resolve) => { answer = () => resolve(ok({ plan: surfacePlan(TASKS) })); }),
    });
    let turn: Promise<void> = Promise.resolve();
    await act(async () => { turn = a.handle({ type: 'sendMessage', text: 'go', typed: true }); });
    await type(a, 'use sqlite');
    expect(queued(daemon)).toEqual([]);

    await turnStarts(daemon);
    await settle();

    expect(queued(daemon).map((m) => m.message)).toEqual(['use sqlite']);
    await act(async () => { answer(); await turn; });
  });

  // The error box offers Try Again, which would draw the failed message a second
  // time once the conversation has moved on to a queued one.
  it.each(['before', 'after'])('keeps no Try Again for a failed turn once a queued message goes, its start heard %s the failure', async (order) => {
    let fail = (): void => undefined;
    const { daemon, a } = await twoWindows({
      'plans.converseMessage': () => new Promise((resolve) => { fail = () => resolve({ ok: false, status: 500, error: 'boom', data: { error: 'the planner crashed' } }); }),
    });
    let turn: Promise<void> = Promise.resolve();
    await act(async () => { turn = a.handle({ type: 'sendMessage', text: 'go', typed: true }); });
    await turnStarts(daemon);
    const queuedStarts = () => act(async () => {
      daemon.push('s1', { type: 'planner_turn_ended', turnId: 'u1', outcome: 'error' }, { type: 'planner_turn_started', turnId: 'u2', prompt: 'use sqlite', queued: true });
    });
    const answers = () => act(async () => { fail(); await turn; });

    if (order === 'before') { await queuedStarts(); await answers(); } else { await answers(); await queuedStarts(); }
    await settle();

    expect(a.getSnapshot().state.error).toBe('');
  });

  it('names itself on Stop, so the other window keeps its queued message', async () => {
    const { daemon, a, b } = await twoWindows({ 'plans.stopPlanning': () => ok({ cancelled: true }) });
    await turnStarts(daemon);
    await type(a, 'use sqlite');
    await type(b, 'add a cache');
    const [first, second] = queued(daemon);
    expect(first.client).not.toBe(second.client);

    await act(async () => { await b.handle({ type: 'stopResearch' }); });

    expect(daemon.calls('plans.stopPlanning')).toEqual([[{ sessionId: 's1' }, { client: second.client }]]);
  });

  it('sends the plan an edit was made on, and shows the refusal with the newer plan', async () => {
    const { daemon, a } = await twoWindows({
      'plans.cardEdit': () => ({ ok: false, status: 409, error: OUTDATED, data: { error: OUTDATED, code: 'plan_outdated' } }),
    });
    const loads = daemon.calls('sessions.load').length;
    const shown: string[] = [];
    a.port('conversation').subscribe((msg) => { if (msg.type === 'showError') shown.push(msg.error); });

    await act(async () => { await a.handle({ type: 'editTask', taskId: 't1', edit: { kind: 'prompt', prompt: 'mine' }, revision: 'r1' }); });
    await settle();

    expect(daemon.calls('plans.cardEdit')).toEqual([[{ sessionId: 's1', taskId: 't1', revision: 'r1' }, { kind: 'prompt', prompt: 'mine' }]]);
    await waitFor(() => expect(daemon.calls('sessions.load').length).toBeGreaterThan(loads));
    expect(shown).toContain(OUTDATED);
  });

  // The window's own save comes back too, with a picker of it perhaps open: nothing may go back to loading.
  it('reads changed settings without putting the pickers back into loading', async () => {
    const { daemon, a } = await twoWindows({
      'runners.list': () => ok({ runners: [] }),
      'models.list': () => ok({ models: [], modelsByRunner: {}, modesByRunner: {}, providers: [] }),
      'settings.get': () => ok({ aiProvider: 'openrouter', modelAllowlist: {} }),
    });
    await settle();
    const seen: string[] = [];
    a.port('conversation').subscribe((msg) => {
      if (msg.type === 'agentDetection' || msg.type === 'modelDiscovery') seen.push(`${msg.type}:${msg.state}`);
      if (msg.type === 'setModelAllowlist') seen.push(msg.type);
    });

    await act(async () => { daemon.push('s1', { type: 'settings_changed' }); });

    await waitFor(() => expect(seen).toContain('setModelAllowlist'));
    expect(seen).not.toContain('agentDetection:detecting');
    expect(seen).not.toContain('modelDiscovery:loading');
  });

  it('keeps known providers drawn while an unrelated settings change rereads a pending catalog', async () => {
    const catalog = { models: [], modelsByRunner: {}, modesByRunner: {}, providers: ['anthropic'] };
    let hold = false;
    let release: (() => void) | undefined;
    const { daemon, a } = await twoWindows({
      'runners.list': () => ok({ runners: [{ id: 'claude-code', name: 'Claude Code', enabled: true }] }),
      'models.list': () => hold ? new Promise((resolve) => { release = () => resolve(ok(catalog)); }) : ok(catalog),
      'settings.get': () => ok({ aiProvider: 'anthropic', modelAllowlist: {} }),
    });
    const providers: string[][] = [];
    a.port('conversation').subscribe((msg) => { if (msg.type === 'setConfiguredProviders') providers.push(msg.providers); });
    await act(() => a.handle({ type: 'ready' }));
    await settle();
    expect(providers.at(-1)).toEqual(['anthropic']);
    const reads = daemon.calls('models.list').length;
    hold = true;

    await act(async () => { daemon.push('s1', { type: 'settings_changed', changedKeys: ['maxParallel'] }); });
    await waitFor(() => expect(daemon.calls('models.list').length).toBeGreaterThan(reads));
    await waitFor(() => expect(providers.length).toBeGreaterThan(0));
    expect(providers.at(-1)).toEqual(['anthropic']);

    await act(async () => { release?.(); await settle(); });
  });

  // A planner pick answers once what it saved is drawn, which a read started meanwhile must not take from it.
  it('answers a planner pick before its pending catalog read after an unrelated settings change', async () => {
    let release = (): void => undefined;
    let hold = false;
    const models = () => ok({ models: [], modelsByRunner: {}, modesByRunner: {}, providers: [] });
    const { daemon, a } = await twoWindows({
      'runners.list': () => ok({ runners: [] }),
      'models.list': () => (hold ? new Promise((resolve) => { release = () => resolve(models()); }) : models()),
      'settings.get': () => ok({ aiProvider: 'openrouter', modelAllowlist: {} }),
    });
    await settle();
    hold = true;
    let saved = false;
    let pick: Promise<void> = Promise.resolve();
    await act(async () => { pick = a.handle({ type: 'setPlanner', provider: 'openrouter', requestId: 'p1' }).then(() => { saved = true; }); });
    await settle();
    const reads = daemon.calls('models.list').length;
    hold = false;

    await act(async () => { daemon.push('s1', { type: 'settings_changed', changedKeys: ['maxParallel'] }); });
    await settle();

    expect(saved).toBe(true);
    // The unrelated settings frame does not invalidate the catalog; only the window with no detection of its own under way has read again.
    expect(daemon.calls('models.list')).toHaveLength(reads + 1);
    await act(async () => { release(); await pick; });
    await waitFor(() => expect(daemon.calls('models.list')).toHaveLength(reads + 2));
  });

  // Bug: a default the daemon moved and could not save was named in no answer the desktop read, and the next start lost it.
  it('says once that the default planner could not be saved, when a read after a change names it', async () => {
    let unsaved: string[] = [];
    const { daemon, a } = await twoWindows({
      'runners.list': () => ok({ runners: [] }),
      'models.list': () => ok({ models: [], modelsByRunner: {}, modesByRunner: {}, providers: [] }),
      'settings.get': () => ok({ aiProvider: 'openrouter', modelAllowlist: {}, ...(unsaved.length > 0 ? { unsavedEnvKeys: unsaved } : {}) }),
    });
    await settle();
    const seen: unknown[] = [];
    a.port('conversation').subscribe((msg) => { seen.push(msg); });
    const said = () => JSON.stringify(seen).split('The default planner is in use, but could not be saved').length - 1;

    unsaved = ['AI_PROVIDER', 'ORCHESTRATOR_MODEL'];
    await act(async () => { daemon.push('s1', { type: 'settings_changed' }); });
    await waitFor(() => expect(said()).toBe(1));
    const reads = daemon.calls('settings.get').length;
    await act(async () => { daemon.push('s1', { type: 'settings_changed' }); });
    await waitFor(() => expect(daemon.calls('settings.get').length).toBeGreaterThanOrEqual(reads + 2));
    await settle();
    expect(said()).toBe(1);
  });

  it('reads its settings again when the daemon says they changed', async () => {
    const { daemon } = await twoWindows();
    await settle();
    const reads = daemon.calls('settings.get').length;

    await act(async () => { daemon.push('s1', { type: 'settings_changed' }); });

    // Once per window: each draws its own copy.
    await waitFor(() => expect(daemon.calls('settings.get').length).toBeGreaterThanOrEqual(reads + 2));
  });
});
