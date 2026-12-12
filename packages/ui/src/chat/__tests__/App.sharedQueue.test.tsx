import React from 'react';
import { describe, it, expect, beforeEach } from 'vitest';
import { render, fireEvent } from '@testing-library/react';
import App from '../../test/ChatApp';
import { api, post } from './webview';

/* The chat's side of two clients on one session (ADR-0084 M8). */
const textarea = () => document.querySelector('.chat-input-row textarea') as HTMLTextAreaElement;
const press = (key: string) => fireEvent.keyDown(textarea(), { key });
const rows = () => [...document.querySelectorAll('.pending-message-text')].map((e) => e.textContent);
const removes = () => [...document.querySelectorAll<HTMLButtonElement>('.pending-message-remove')];
const mine = { id: 'q1', text: 'use sqlite', own: true };
const theirs = { id: 'q2', text: 'add a cache', own: false };

describe('the shared planner queue', () => {
  beforeEach(() => {
    render(<App />);
    api.post.mockClear();
    post({ type: 'plannerTurn', active: true });
  });

  it('draws every client\'s queued prompts, each with a remove', () => {
    post({ type: 'sharedQueue', queue: [mine, theirs] });

    expect(rows()).toEqual(['use sqlite', 'add a cache']);
    fireEvent.click(removes()[1]);
    expect(api.post).toHaveBeenCalledWith({ type: 'unqueuePrompt', id: 'q2', toComposer: true });
  });

  it('offers Send all now for them, and keeps it once the turn is over', () => {
    post({ type: 'sharedQueue', queue: [theirs] });
    post({ type: 'plannerTurn', active: false });

    fireEvent.click(document.querySelector('.pending-messages-now') as HTMLButtonElement);

    expect(api.post).toHaveBeenCalledWith({ type: 'sendMessageNow', text: '' });
  });

  it('takes back this client\'s own on Esc', () => {
    post({ type: 'sharedQueue', queue: [mine, theirs] });
    press('Escape');
    expect(api.post).toHaveBeenCalledWith({ type: 'unsendPrompt', toComposer: true });
  });

  it('arms the stop on Esc when only another client\'s waits', () => {
    post({ type: 'sharedQueue', queue: [theirs] });
    press('Escape');
    expect(api.post).not.toHaveBeenCalled();
    press('Escape');
    expect(api.post).toHaveBeenCalledWith({ type: 'stopResearch' });
  });
});
