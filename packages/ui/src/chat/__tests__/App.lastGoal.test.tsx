import React from 'react';
import { beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { LastGoal } from '@ordewell/core';
import App from '../../test/ChatApp';
import { TouchContext } from '../touch';
import { api, post } from './webview';

const LAST: LastGoal = { sessionId: 'session-1', goal: 'Add rate limiting', done: 4, total: 4, passed: true, merge: 'unmerged' };
const reads = (): number => api.post.mock.calls.filter(([msg]) => msg.type === 'readLastGoal').length;
const canPlan = (): void => {
  post({ type: 'setConfiguredProviders', providers: ['openrouter'] });
  post({ type: 'setPlannerBackends', backends: [], provider: 'openrouter' });
};

describe('the empty screen\'s last session', () => {
  beforeEach(() => { api.post.mockClear(); });

  it('is asked for once the screen shows, and opened with one click', () => {
    render(<App />);
    canPlan();
    expect(reads()).toBe(1);

    post({ type: 'lastGoal', last: LAST });
    fireEvent.click(screen.getByRole('button', { name: /^Last: Add rate limiting/ }));

    expect(api.post).toHaveBeenLastCalledWith({ type: 'openSession', sessionId: 'session-1' });
  });

  // Bug: the desktop's button showed the sidebar that was open already.
  it.each([['chat', 1], ['conversation', 0]] as const)('in the %s layout has Load Previous Session beside it %i times', (layout, times) => {
    render(<App layout={layout} />);
    canPlan();
    post({ type: 'lastGoal', last: LAST });
    expect(screen.getByRole('button', { name: /^Last: Add rate limiting/ })).toBeInTheDocument();
    expect(screen.queryAllByRole('button', { name: 'Load Previous Session' })).toHaveLength(times);
  });

  it('is asked for anew when the screen comes back, with nothing of the one before shown meanwhile', () => {
    render(<App />);
    canPlan();
    post({ type: 'lastGoal', last: LAST });
    post({ type: 'plannerTurn', active: true });
    post({ type: 'showError', error: 'x' });
    expect(screen.queryByText('What would you like to build?')).toBeNull();

    post({ type: 'plannerTurn', active: false });
    post({ type: 'restoreChat' });
    post({ type: 'setState', state: 'empty' });

    expect(screen.getByText('What would you like to build?')).toBeInTheDocument();
    expect(reads()).toBe(2);
    expect(screen.queryByText('Add rate limiting')).toBeNull();
  });

  it('stands alone after a merged run is left for a new session: what that run left open went with it', () => {
    render(<App />);
    canPlan();
    post({ type: 'plannerTurn', active: true });
    post({ type: 'plannerTurn', active: false });
    post({ type: 'runView', view: { tasks: [], runMerge: null, handoff: null, mergeResult: null, nextGoal: 'Take care of #1/F1' } });
    expect(screen.getByRole('button', { name: /^Next: / })).toBeInTheDocument();

    post({ type: 'restoreChat' });
    post({ type: 'setState', state: 'empty' });
    post({ type: 'lastGoal', last: { ...LAST, merge: 'merged' } });

    expect(screen.getByRole('button', { name: /^Last: Add rate limiting/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Next: / })).toBeNull();
  });

  it('is never asked for on the phone, whose app lists the sessions itself', () => {
    render(<TouchContext.Provider value={{ commands: [] }}><App /></TouchContext.Provider>);
    canPlan();
    post({ type: 'lastGoal', last: LAST });

    expect(reads()).toBe(0);
    expect(screen.queryByText('Add rate limiting')).toBeNull();
  });
});
