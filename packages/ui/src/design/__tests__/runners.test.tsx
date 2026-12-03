import React from 'react';
import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import { RunnerBadge, RunnerNamesContext } from '../runners';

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
