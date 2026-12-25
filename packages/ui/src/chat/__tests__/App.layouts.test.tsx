import React from 'react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, fireEvent, screen, within, act } from '@testing-library/react';
import { RUN_SETTINGS_DEFAULTS, type DisplayBlock } from '@ordewell/core';
import App, { type ChatLayout, type TaskSelection } from '../App';
import { ChatBridgeContext } from '../../bridge';
import type { HostToWebview, WebviewToHost } from '../../shared/protocol';
import { testBridge } from '../../test/hostApi';
import { api, hostOffersDelegation, post } from './webview';

const bridge = testBridge<WebviewToHost, HostToWebview>();

function mount(layout: ChatLayout, extra: { selection?: TaskSelection; goal?: string } = {}) {
  return render(<ChatBridgeContext.Provider value={bridge}><App layout={layout} {...extra} /></ChatBridgeContext.Provider>);
}

const now = new Date().toISOString();
const task = (id: string, order: number, over: Record<string, unknown> = {}) => ({
  id, order, title: `Task ${order}`, description: `Do ${order}`, type: 'ai' as const, status: 'pending' as const,
  dependencies: [], subtasks: [], assignedRunner: 'claude-code', taskMode: 'build', ...over,
});
const plan = (status: 'draft' | 'approved', tasks = [task('a', 1), task('b', 2, { dependencies: ['a'] })]) => ({
  tasks, generatedAt: now, status, runners: ['claude-code'], lastUpdated: now,
});

const said: DisplayBlock[] = [
  { type: 'message', id: 'm1', role: 'user', text: 'Add a greeting', streaming: false },
  { type: 'message', id: 'm2', role: 'assistant', text: 'Here is a plan.', streaming: false },
];
const converse = () => post({ type: 'conversationPatch', order: said.map((b) => b.id), changed: said });

describe('App — a child plan asked for in the plan list (ADR-0055 D20)', () => {
  beforeEach(() => api.post.mockClear());
  const child = { sessionId: 'child', parent: 'root', node: '0/1', taskId: 'd', title: 'Delegate', depth: 1, state: 'working' as const };
  const view = { type: 'childView' as const, view: { child, goal: 'Child goal', plan: null, run: { tasks: [], runMerge: null, handoff: null, mergeResult: null } } };

  it('asks the host for the task\'s one child at once, and leaves drawing it to the conversation', () => {
    mount('plan');
    hostOffersDelegation();
    post({ type: 'planUpdated', plan: plan('approved', [task('d', 1, { type: 'delegated', goal: 'Child goal' })]) } as never);
    post({ type: 'children', rootId: 'root', children: [child] });
    fireEvent.click(screen.getByRole('button', { name: 'Open subplanner' }));
    expect(api.post).toHaveBeenCalledWith({ type: 'openChild', childId: 'child' });
    post({ type: 'childOpening', childId: 'child' });
    post(view);
    expect(screen.queryByText('Back to parent')).toBeNull();
    expect(screen.getByText('Task 1')).toBeTruthy();
  });

  it('draws it in the conversation, also after the person had left the last one', () => {
    mount('conversation');
    post({ type: 'childOpening', childId: 'child' });
    post(view);
    fireEvent.click(screen.getByRole('button', { name: 'Back to parent' }));
    post(view);
    expect(screen.queryByText('Child goal')).toBeNull();
    post({ type: 'childOpening', childId: 'child' });
    post(view);
    expect(screen.getByText('Child goal')).toBeTruthy();
  });
});

describe('App — the desktop planner tab (docs/desktop/design.md, W2/W3)', () => {
  beforeEach(() => api.post.mockClear());

  it('names each speaker and closes the setup once there is a conversation', () => {
    mount('conversation');
    expect(screen.getByRole('button', { name: /Settings/ }).getAttribute('aria-expanded')).toBe('true');
    converse();
    expect(document.querySelector('.chat-msg-user .chat-msg-speaker')?.textContent).toBe('You');
    expect(document.querySelector('.chat-msg-planner .chat-msg-speaker')?.textContent).toBe('Planner');
    expect(screen.getByRole('button', { name: /Settings/ }).getAttribute('aria-expanded')).toBe('false');
  });

  it('starts the next session with its own setup and an empty composer', () => {
    mount('conversation');
    converse();
    const settings = () => screen.getByRole('button', { name: /Settings/ });
    fireEvent.click(settings());
    expect(settings().getAttribute('aria-expanded')).toBe('true');
    const composer = () => screen.getByRole('textbox', { name: 'Message the planner' }) as HTMLTextAreaElement;
    fireEvent.change(composer(), { target: { value: 'half-typed for the last session' } });

    post({ type: 'restoreChat' });
    post({ type: 'conversationPatch', order: [], changed: [] });
    expect(settings().getAttribute('aria-expanded')).toBe('true');
    expect(composer().value).toBe('');

    // The open setup was chosen in the last session: this one closes it once it converses.
    converse();
    expect(settings().getAttribute('aria-expanded')).toBe('false');
  });

  describe('in a window too short for the setup and the empty conversation both', () => {
    let listeners: ((event: { matches: boolean }) => void)[] = [];
    let short = true;
    beforeEach(() => {
      listeners = [];
      short = true;
      vi.stubGlobal('matchMedia', (query: string) => ({
        // Only the height query is short; any other the app asks is not.
        get matches() { return /max-height/.test(query) && short; },
        media: query,
        addEventListener: (_type: string, listener: (event: { matches: boolean }) => void) => { listeners.push(listener); },
        removeEventListener: (_type: string, listener: (event: { matches: boolean }) => void) => { listeners = listeners.filter((l) => l !== listener); },
      }));
      return () => { vi.unstubAllGlobals(); };
    });
    const settings = () => screen.getByRole('button', { name: /Settings/ });
    const resize = (to: boolean) => { short = to; act(() => { for (const listener of [...listeners]) listener({ matches: to }); }); };

    it('starts with the setup closed, a click away, and leaves the empty state the room', () => {
      mount('conversation');
      expect(settings().getAttribute('aria-expanded')).toBe('false');
      expect(document.querySelector('.setup-panel-body')).toHaveClass('collapsed');
      fireEvent.click(settings());
      expect(settings().getAttribute('aria-expanded')).toBe('true');
    });

    it('follows the window until the person chooses, and never after', () => {
      mount('conversation');
      resize(false);
      expect(settings().getAttribute('aria-expanded')).toBe('true');
      resize(true);
      expect(settings().getAttribute('aria-expanded')).toBe('false');
      fireEvent.click(settings());
      resize(false);
      resize(true);
      expect(settings().getAttribute('aria-expanded')).toBe('true');
    });

    it('starts the next session closed too', () => {
      mount('conversation');
      fireEvent.click(settings());
      post({ type: 'restoreChat' });
      post({ type: 'conversationPatch', order: [], changed: [] });
      expect(settings().getAttribute('aria-expanded')).toBe('false');
    });

    it('leaves VS Code’s sidebar setup open, as it was', () => {
      mount('chat');
      expect(settings().getAttribute('aria-expanded')).toBe('true');
    });
  });

  it('closes the setup at once when the conversation takes the room, and slides it only for a click', () => {
    mount('conversation');
    const body = () => document.querySelector('.setup-panel-body');
    converse();
    expect(body()).toHaveClass('collapsed');
    // The automatic close lands in one frame: no emptied panel over the first message (F3).
    expect(body()).toHaveClass('instant');
    fireEvent.click(screen.getByRole('button', { name: /Settings/ }));
    expect(body()).not.toHaveClass('collapsed');
    expect(body()).not.toHaveClass('instant');
  });

  it('answers a draft at the foot of the conversation: run starts it, ask for changes goes to the composer', () => {
    mount('conversation');
    converse();
    post({ type: 'planUpdated', plan: plan('draft') });
    const card = screen.getByRole('region', { name: 'Plan ready to run' });
    expect(within(card).getByRole('heading').textContent).toContain('2 tasks · 1 runner');

    fireEvent.click(within(card).getByRole('button', { name: 'Ask for changes' }));
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Message the planner' }));

    fireEvent.click(within(card).getByRole('button', { name: /Run plan/ }));
    expect(api.post).toHaveBeenCalledWith(expect.objectContaining({ type: 'sendSystemCommand', command: 'executePlan' }));
  });

  it('says on the run card that nothing runs until Run plan while autorun is off, and warns while it is on', () => {
    mount('conversation');
    converse();
    post({ type: 'planUpdated', plan: plan('draft') });
    const card = screen.getByRole('region', { name: 'Plan ready to run' });
    post({ type: 'setRunSettings', autonomous: false, run: { ...RUN_SETTINGS_DEFAULTS, autorun: false }, maxParallel: 5 });
    expect(card).toHaveTextContent('Nothing runs until Run plan.');

    post({ type: 'setRunSettings', autonomous: false, run: { ...RUN_SETTINGS_DEFAULTS, autorun: true }, maxParallel: 5 });
    expect(card).toHaveTextContent('Autorun is on. A plan starts as soon as the planner submits it.');
    expect(card).not.toHaveTextContent('Nothing runs');
  });

  it('offers no run card once the plan is approved', () => {
    mount('conversation');
    post({ type: 'planUpdated', plan: plan('approved') });
    expect(screen.queryByRole('region', { name: 'Plan ready to run' })).toBeNull();
  });

  it('keeps VS Code’s sidebar as it was: no speaker names and no approval card', () => {
    mount('chat');
    converse();
    post({ type: 'planUpdated', plan: plan('draft') });
    expect(document.querySelector('.chat-msg-speaker')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Plan ready to run' })).toBeNull();
  });
});

describe('App — the desktop plan panel (docs/desktop/design.md, W4)', () => {
  beforeEach(() => api.post.mockClear());

  it('says there is no plan yet in the design’s words', () => {
    mount('plan');
    expect(screen.getByText('No plan yet. Describe a goal to the planner.')).toBeTruthy();
  });

  it('does not ask for a goal while the planner works on the one just sent', () => {
    mount('plan');
    post({ type: 'plannerTurn', active: true, startedAt: new Date().toISOString() });
    expect(screen.queryByText(/Describe a goal/)).toBeNull();
    expect(screen.getByText('The planner is drafting the plan.')).toBeTruthy();
  });

  it('heads the plan with its goal, draws compact rows, and selects a task from its row without opening a tab', () => {
    const onChange = vi.fn();
    const onOpen = vi.fn();
    mount('plan', { goal: 'Greet the user', selection: { taskId: null, onChange, onOpen } });
    post({ type: 'planUpdated', plan: plan('draft') });

    expect(screen.getByText('Greet the user')).toBeTruthy();
    const rows = document.querySelectorAll('.task-heading');
    expect(rows).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'Execute Plan' })).toBeNull();

    fireEvent.click(rows[1]);
    expect(onChange).toHaveBeenCalledWith('b');
    expect(onOpen).not.toHaveBeenCalled();
  });
});
