import React from 'react';
import { beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import App from '../../test/ChatApp';
import { api, post } from './webview';

/** The goal a merged run left, under the empty composer: the host says which, and one click puts it in the box. */

const GOAL = 'Take care of #1/F1: The Windows installer was not tested';
const composer = (): HTMLTextAreaElement => document.querySelector<HTMLTextAreaElement>('.chat-input-wrapper textarea')!;
const offer = (nextGoal?: string): void => post({ type: 'runView', view: { tasks: [], runMerge: null, handoff: null, mergeResult: null, nextGoal, whatNext: nextGoal ? true : undefined } });
const merged = (whatNext?: true): void => post({ type: 'runView', view: { tasks: [], runMerge: null, handoff: null, mergeResult: null, whatNext } });
const row = (): HTMLElement | null => screen.queryByRole('button', { name: `Next: ${GOAL}` });

describe('the empty composer after a merge that left nothing open', () => {
  it('asks what is next, and has tips only from then on', () => {
    render(<App />);
    expect(composer().placeholder).toBe('Describe what you want to build, or type / for commands');
    merged(true);
    expect(composer().placeholder).toBe('What next?');
    expect(composer()).toHaveAccessibleDescription('What next?');
    merged(undefined);
    expect(composer().placeholder).toMatch(/^Tip: Use \//);
  });
});

describe('the next goal under the empty composer', () => {
  beforeEach(() => {
    render(<App />);
    offer(GOAL);
  });

  it('goes into the message box to edit on a click, and nothing is sent', () => {
    api.post.mockClear();
    fireEvent.click(row()!);

    expect(composer().value).toBe(GOAL);
    expect(document.activeElement).toBe(composer());
    expect(row()).toBeNull();
    expect(api.post.mock.calls.filter(([message]) => (message as { type: string }).type === 'prompt' || (message as { type: string }).type === 'sendMessage')).toEqual([]);
  });

  it('takes the tip\'s place, and the tip is back once it is gone', () => {
    expect(composer().placeholder).not.toContain('Tip:');
    offer(undefined);
    expect(row()).toBeNull();
    expect(composer().placeholder).toContain('Tip:');
  });

  it('gives way to what the person types', () => {
    fireEvent.change(composer(), { target: { value: 'Add a dark theme' } });
    expect(row()).toBeNull();
    expect(composer().value).toBe('Add a dark theme');
  });

  it('is out of the way while the planner works', () => {
    post({ type: 'plannerTurn', active: true });
    expect(row()).toBeNull();
  });

  it('draws a task\'s words as text', () => {
    offer('Take care of #1/F1: <img src=x> **bold** [link](https://example.com)');
    const drawn = screen.getByRole('button', { name: 'Next: Take care of #1/F1: <img src=x> **bold** [link](https://example.com)' });
    expect(drawn.querySelector('img, a, strong')).toBeNull();
  });
});
