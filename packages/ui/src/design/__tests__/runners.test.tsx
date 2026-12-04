import React from 'react';
import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import { RUNNER_LABELS } from '@ordewell/core/plan-utils';
import { RunnerBadge, RunnerNamesContext, runnerName } from '../runners';

const badge = (container: HTMLElement) => container.querySelector('.ow-runner-badge')!;

describe('the badge of a runner account (ADR-0082)', () => {
  it('names an account by its agent and its id, in the agent\'s colour, when no list names it', () => {
    const { container } = render(<RunnerBadge runner="claude-code:work" />);
    expect(badge(container).textContent).toBe('Claude Code · work');
    expect(badge(container).getAttribute('title')).toBe('Claude Code · work');
    expect(badge(container).classList.contains('ow-runner-claude-code')).toBe(true);
    expect(badge(container).classList.contains('ow-runner-other')).toBe(false);
  });

  it('names it as the host\'s runner list does, and shortens only the agent in a narrow row', () => {
    const { container } = render(
      <RunnerNamesContext.Provider value={{ 'claude-code:work': 'Claude Code · Client A' }}>
        <RunnerBadge runner="claude-code:work" short />
      </RunnerNamesContext.Provider>,
    );
    expect(badge(container).textContent).toBe('Claude · Client A');
    expect(badge(container).getAttribute('title')).toBe('Claude Code · Client A');
  });
});

describe('the name of every runner Ordewell ships', () => {
  it.each(Object.entries(RUNNER_LABELS))('%s reads %s', (id, label) => {
    expect(runnerName(id)).toBe(label);
  });

  it('names a Kimi Code account as the host lists it, in neutral for an agent with no colour of its own', () => {
    expect(runnerName('kimi-code:work', { listed: 'Kimi Code · Day job' })).toBe('Kimi Code · Day job');
    const { container } = render(<RunnerBadge runner="kimi-code" />);
    expect(badge(container).textContent).toBe('Kimi Code');
    expect(badge(container).classList.contains('ow-runner-other')).toBe(true);
  });
});
