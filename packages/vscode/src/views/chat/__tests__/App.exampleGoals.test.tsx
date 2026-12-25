import React from 'react';
import { beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { IsolationPreview } from '@ordewell/core';
import App from '../App';
import { api, hostBridge, post } from './hostBridge';

const READY: IsolationPreview = { status: 'ready', shared: [], repos: [{ path: '.', head: { kind: 'branch', branch: 'main', commit: 'a1b2c3d' }, dirty: false }] };
const REVIEW = 'Review this project and list the five riskiest places. Change no files.';
const composer = (): HTMLTextAreaElement => document.querySelector('textarea')!;
const examples = (): Element | null => document.querySelector('.empty-state-examples');

describe('the empty conversation\'s example goals', () => {
  beforeEach(() => {
    render(<App />);
    hostBridge();
    post({ type: 'setConfiguredProviders', providers: ['openrouter'] });
  });

  it('waits for the folder to be read, then fills the composer with the one chosen and sends nothing', () => {
    expect(examples()).toBeNull();
    post({ type: 'isolationPreview', preview: READY });
    api.postMessage.mockClear();

    fireEvent.click(screen.getByRole('button', { name: REVIEW }));

    expect(composer().value).toBe(REVIEW);
    expect(document.activeElement).toBe(composer());
    expect(api.postMessage).not.toHaveBeenCalled();
    expect(examples()?.classList.contains('hidden')).toBe(true);
  });

  it('goes as the user types, and the same one can be chosen again after clearing', () => {
    post({ type: 'isolationPreview', preview: READY });
    fireEvent.click(screen.getByRole('button', { name: REVIEW }));
    fireEvent.change(composer(), { target: { value: '' } });
    expect(examples()?.classList.contains('hidden')).toBe(false);
    fireEvent.click(screen.getByText(REVIEW));
    expect(composer().value).toBe(REVIEW);
    fireEvent.change(composer(), { target: { value: 'my own' } });
    expect(examples()?.classList.contains('hidden')).toBe(true);
  });

  it('does not come back into the composer of the next session', () => {
    post({ type: 'isolationPreview', preview: READY });
    fireEvent.click(screen.getByRole('button', { name: REVIEW }));
    fireEvent.keyDown(composer(), { key: 'Enter' });
    expect(composer().value).toBe('');
    post({ type: 'restoreChat' });
    post({ type: 'setState', state: 'empty' });
    expect(composer().value).toBe('');
  });

  it('offers an empty folder goals that need nothing in it', () => {
    post({ type: 'isolationPreview', preview: { status: 'no-repo', shared: [], repos: [], emptyFolder: true } });
    expect(screen.queryByText(REVIEW)).toBeNull();
    expect(screen.getByRole('button', { name: 'Build a command-line to-do list, with tests' })).toBeTruthy();
  });
});
