import React from 'react';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { render, fireEvent, act, screen } from '@testing-library/react';
import App from '../App';
import { hostBridge } from './hostBridge';

function send(text: string, ctrlKey = false) {
  const box = document.querySelector('.chat-input-row textarea') as HTMLTextAreaElement;
  fireEvent.change(box, { target: { value: text } });
  fireEvent.keyDown(box, { key: 'Enter', ctrlKey });
}

const helpOutput = () => document.querySelector('.slash-output');

describe('App: /help', () => {
  afterEach(() => vi.useRealTimers());

  it('keeps the help list visible for at least a minute', () => {
    render(<App />);
    hostBridge();
    vi.useFakeTimers();
    send('/help');
    expect(helpOutput()).not.toBeNull();
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(helpOutput()).not.toBeNull();
  });

  it('can close the help list and open it again', () => {
    render(<App />);
    hostBridge();
    send('/help');
    fireEvent.click(screen.getByRole('button', { name: 'Close', exact: true }));
    expect(helpOutput()).toBeNull();
    send('/help');
    expect(helpOutput()).not.toBeNull();
  });

  it.each(['continue planning', '/inbox', '/new', '/planner'])('clears help when sending %s', (text) => {
    render(<App />);
    hostBridge();
    send('/help');
    expect(helpOutput()).not.toBeNull();
    send(text);
    expect(helpOutput()).toBeNull();
  });

  it.each([false, true])('clears help when sending during a planner turn (send now: %s)', (ctrlKey) => {
    render(<App />);
    const host = hostBridge();
    host.session({ type: 'planner_turn_started', turnId: 'turn-1', prompt: 'plan it' });
    send('/help');
    expect(helpOutput()).not.toBeNull();
    send('include tests', ctrlKey);
    expect(helpOutput()).toBeNull();
  });

  it('clears help when sending all held prompts', () => {
    render(<App />);
    const host = hostBridge();
    host.session({ type: 'planner_turn_started', turnId: 'turn-1', prompt: 'plan it' });
    host.provider.conversation.holdPrompt('include tests');
    send('/help');
    expect(helpOutput()).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Send all now/i }));
    expect(helpOutput()).toBeNull();
  });
});
