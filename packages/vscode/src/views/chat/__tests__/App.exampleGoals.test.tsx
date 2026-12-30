import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { IsolationPreview } from '@ordewell/core';
import App from '../App';
import { api, hostBridge, post } from './hostBridge';

const READY: IsolationPreview = { status: 'ready', code: true, shared: [], repos: [{ path: '.', head: { kind: 'branch', branch: 'main', commit: 'a1b2c3d' }, dirty: false }] };
const REVIEW = 'Review this project and list the five riskiest places. Change no files.';
const composer = (): HTMLTextAreaElement => document.querySelector('textarea')!;
const choose = (): Promise<void> => act(async () => { fireEvent.click(screen.getByRole('button', { name: REVIEW })); });
const examples = (): Element | null => document.querySelector('.empty-state-examples');

describe('the empty conversation\'s example goals', () => {
  beforeEach(() => {
    render(<App />);
    hostBridge();
    post({ type: 'setConfiguredProviders', providers: ['openrouter'] });
  });

  it('waits for the folder to be read, then fills the composer with the one chosen and sends nothing', async () => {
    expect(examples()).toBeNull();
    post({ type: 'isolationPreview', preview: READY });
    api.postMessage.mockClear();

    await choose();

    expect(composer().value).toBe(REVIEW);
    expect(document.activeElement).toBe(composer());
    expect(api.postMessage).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: REVIEW })).toBeVisible();
  });

  it('stays while the user types, until the first message is sent, and the same one can be chosen again', async () => {
    post({ type: 'isolationPreview', preview: READY });
    await choose();
    fireEvent.change(composer(), { target: { value: '' } });
    await choose();
    expect(composer().value).toBe(REVIEW);
    fireEvent.change(composer(), { target: { value: 'my own' } });
    expect(screen.getByRole('button', { name: REVIEW })).toBeVisible();
    fireEvent.keyDown(composer(), { key: 'Enter' });
    expect(examples()).toBeNull();
  });

  describe('over words of the user\'s own', () => {
    afterEach(() => { Reflect.deleteProperty(document, 'execCommand'); });

    it('goes in as an edit of the whole box, which the browser\'s own undo takes back', async () => {
      post({ type: 'isolationPreview', preview: READY });
      fireEvent.change(composer(), { target: { value: 'my own words' } });
      const edits: { command: string; over: string; text?: string }[] = [];
      document.execCommand = vi.fn((command: string, _ui?: boolean, text?: string) => {
        const box = document.activeElement as HTMLTextAreaElement;
        edits.push({ command, over: box.value.slice(box.selectionStart, box.selectionEnd), text });
        fireEvent.change(box, { target: { value: text } });
        return true;
      });

      await choose();

      expect(edits).toEqual([{ command: 'insertText', over: 'my own words', text: REVIEW }]);
      expect(composer().value).toBe(REVIEW);
    });

    it('keeps them under the example where the browser cannot make such an edit', async () => {
      post({ type: 'isolationPreview', preview: READY });
      fireEvent.change(composer(), { target: { value: 'my own words' } });
      await choose();
      expect(composer().value).toContain(REVIEW);
      expect(composer().value).toContain('my own words');
    });
  });

  it('does not come back into the composer of the next session', async () => {
    post({ type: 'isolationPreview', preview: READY });
    await choose();
    fireEvent.keyDown(composer(), { key: 'Enter' });
    expect(composer().value).toBe('');
    post({ type: 'restoreChat' });
    post({ type: 'setState', state: 'empty' });
    expect(composer().value).toBe('');
  });

  it('offers an empty folder goals that need nothing in it', async () => {
    post({ type: 'isolationPreview', preview: { status: 'no-repo', shared: [], repos: [], emptyFolder: true } });
    expect(screen.queryByText(REVIEW)).toBeNull();
    expect(screen.getByRole('button', { name: 'Build a command-line to-do list' })).toBeTruthy();
  });
});
