import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RUN_SETTINGS_DEFAULTS } from '@ordewell/core';
import type { RouteParams } from '../../../shared/routes';
import { DaemonHost } from '../DaemonHost';
import { ChatSurface } from '../useSession';
import { fakeDaemon, ok, surfacePlan } from './fakeDaemon';

/**
 * A goal sent before the window has the daemon's runner list: the person has
 * picked no runner, so the window names none and the daemon plans with what is
 * enabled. Here that is OpenRouter alone, and the daemon refuses, as the real
 * one does, a goal that names only runners that are off.
 */
const WORKSPACE = '/work/acme';
const ENABLED = 'openrouter';
const REFUSAL = 'None of the requested runners are enabled. Send the goal again to plan for the enabled one (openrouter), or turn on another under Runners (/runners in the terminal UI).';

let hosts: DaemonHost[] = [];
afterEach(() => {
  for (const host of hosts) host.dispose();
  hosts = [];
});

function onlyOpenRouter() {
  return fakeDaemon({
    // Never answers: the moment this is about.
    'runners.list': () => new Promise<never>(() => undefined),
    'settings.get': ok({
      aiProvider: 'openrouter', orchestratorModel: 'any', plannerThinkingEffort: '',
      autonomousMode: false, maxParallel: 3, modelAllowlist: {}, plannerModels: {}, run: { ...RUN_SETTINGS_DEFAULTS },
    }),
    'models.list': ok({ models: [], modesByRunner: {}, providers: ['openrouter'], orchestratorModels: [], providerErrors: {}, modelsByRunner: {}, orchestratorModel: 'any' }),
    'plans.converseStart': (params: RouteParams | undefined, body) => {
      const { runners } = body as { runners?: string[] };
      if (runners && !runners.includes(ENABLED)) return { ok: false, status: 500, error: 'failed', data: { error: REFUSAL } };
      return ok({ ok: true, sessionId: String(params?.sessionId), turnId: 'turn-1', plan: surfacePlan([], 'draft') });
    },
  });
}

/** The bodies of the goals the window sent. */
const starts = (daemon: ReturnType<typeof fakeDaemon>) =>
  daemon.call.mock.calls.filter(([route]) => route === 'plans.converseStart').map(([, , body]) => body);

async function sendGoal(goal: string): Promise<HTMLTextAreaElement> {
  const box = await screen.findByRole<HTMLTextAreaElement>('textbox');
  fireEvent.change(box, { target: { value: goal } });
  await act(async () => { fireEvent.keyDown(box, { key: 'Enter' }); });
  return box;
}

describe('a goal sent right after the window opens', () => {
  it('names no runner the window has not heard of, and is planned', async () => {
    const daemon = onlyOpenRouter();
    const host = new DaemonHost(WORKSPACE, async () => null, {});
    hosts.push(host);
    render(<ChatSurface host={host} layout="conversation" />);

    await sendGoal('Add a login page');

    await vi.waitFor(() => expect(starts(daemon)).toHaveLength(1));
    expect(starts(daemon)[0]).toMatchObject({ goal: 'Add a login page' });
    expect(starts(daemon)[0]).not.toHaveProperty('runners');
    // Nor a planner or a model of its own: its list has not arrived either.
    expect(starts(daemon)[0]).not.toHaveProperty('planner');
    expect(starts(daemon)[0]).not.toHaveProperty('model');
    expect(screen.queryByText(/None of the requested runners/)).toBeNull();
  });

  it('names none while an agent is still being asked, so none is left out of the plan', async () => {
    const daemon = onlyOpenRouter();
    // The daemon's partial list (`partial=1`): an agent still being probed has no row in it yet.
    daemon.answers['runners.list'] = ok({
      runners: [{ id: 'claude-code', name: 'Claude Code', enabled: true }], orchestratorModel: 'any', pendingRunners: ['codex'],
    });
    const host = new DaemonHost(WORKSPACE, async () => null, {});
    hosts.push(host);
    const { container } = render(<ChatSurface host={host} layout="conversation" />);
    await vi.waitFor(() => expect(container.querySelector('.runner-pills [data-runner="claude-code"] [aria-pressed="true"]')).not.toBeNull());

    await sendGoal('Add a login page');

    await vi.waitFor(() => expect(starts(daemon)).toHaveLength(1));
    expect(starts(daemon)[0]).not.toHaveProperty('runners');
  });

  it('names none in a new session whose list is not there yet, not the list of the session left', async () => {
    const daemon = onlyOpenRouter();
    // The session left has Claude Code alone on; the new one's list never answers.
    daemon.answers['runners.list'] = (params) => (params?.sessionId === 's1'
      ? ok({ runners: [{ id: 'claude-code', name: 'Claude Code', enabled: true }], orchestratorModel: 'any' })
      : new Promise<never>(() => undefined));
    daemon.answers['sessions.load'] = ok({ ok: true, plan: surfacePlan([], 'draft'), goal: 'An earlier goal' });
    const host = new DaemonHost(WORKSPACE, async () => null, {});
    hosts.push(host);
    const { container } = render(<ChatSurface host={host} layout="conversation" />);
    await act(() => host.open('s1'));
    await vi.waitFor(() => expect(container.querySelector('.runner-pills [data-runner="claude-code"] [aria-pressed="true"]')).not.toBeNull());

    await act(async () => { host.newSession(); });
    await sendGoal('Add a login page');

    await vi.waitFor(() => expect(starts(daemon)).toHaveLength(1));
    expect(starts(daemon)[0]).not.toHaveProperty('runners');
  });

  it('names none while the list is read again after a change in Settings', async () => {
    const daemon = onlyOpenRouter();
    daemon.answers['runners.list'] = ok({ runners: [{ id: 'claude-code', name: 'Claude Code', enabled: true }], orchestratorModel: 'any' });
    const host = new DaemonHost(WORKSPACE, async () => null, {});
    hosts.push(host);
    const { container } = render(<ChatSurface host={host} layout="conversation" />);
    await vi.waitFor(() => expect(container.querySelector('.runner-pills [data-runner="claude-code"] [aria-pressed="true"]')).not.toBeNull());
    // Agents were changed since: the pills keep what they showed until the daemon answers again.
    daemon.answers['runners.list'] = () => new Promise<never>(() => undefined);
    await act(async () => { void host.handle({ type: 'refreshModels' }); });

    await sendGoal('Add a login page');

    await vi.waitFor(() => expect(starts(daemon)).toHaveLength(1));
    expect(starts(daemon)[0]).not.toHaveProperty('runners');
  });

  it('is still refused for a picked runner that is switched off, with the words kept in the message box', async () => {
    const daemon = onlyOpenRouter();
    // The list as the window last heard it; Claude Code has been switched off since.
    daemon.answers['runners.list'] = ok({ runners: [{ id: 'claude-code', name: 'Claude Code', enabled: true }], orchestratorModel: 'any' });
    daemon.answers['sessions.get'] = { ok: false, status: 404, error: 'Not Found', data: { error: 'Session not found', code: 'session_not_found' } };
    const host = new DaemonHost(WORKSPACE, async () => null, {});
    hosts.push(host);
    const { container } = render(<ChatSurface host={host} layout="conversation" />);
    await vi.waitFor(() => expect(container.querySelector('.runner-pills [data-runner="claude-code"] [aria-pressed="true"]')).not.toBeNull());

    const box = await sendGoal('Add a login page');

    await vi.waitFor(() => expect(box.value).toBe('Add a login page'));
    expect(starts(daemon)[0]).toMatchObject({ runners: ['claude-code'] });
    expect(await screen.findByText(REFUSAL)).toBeInTheDocument();
    // No message is left drawn as sent, and the error's button only puts it away: the box holds the words.
    // The composer's own two copies aside: its box and the highlight behind it.
    await vi.waitFor(() => expect(screen.queryAllByText('Add a login page', { ignore: 'textarea, .chat-input-highlight-backdrop' })).toEqual([]));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try Again' })); });
    expect(starts(daemon)).toHaveLength(1);
    expect(box.value).toBe('Add a login page');
  });
});
