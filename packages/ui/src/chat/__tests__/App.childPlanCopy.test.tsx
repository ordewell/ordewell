import React from 'react';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import App from '../../test/ChatApp';
import { CHORDS, firstText, installExecCommand, installGuest, mouseSelect, press, type CopyModel, type Guest } from '../../test/webviewCopy';
import { post } from './webview';

describe('VS Code 1.143 webview copy route in a child plan', () => {
  let guest: Guest;
  let copyModel: CopyModel;

  beforeEach(() => {
    copyModel = installExecCommand();
    guest = installGuest('1.143.1');
    render(<App />);
    const child = { sessionId: 'child', parent: 'root', node: '0/1', title: 'Delegate', depth: 1, state: 'parked' as const };
    post({ type: 'childView', view: { child, plan: null, run: { tasks: [], runMerge: null, handoff: null, mergeResult: null } } });
    post({
      type: 'childConversation', childId: 'child',
      message: {
        type: 'conversationPatch', order: ['m1'],
        changed: [{ type: 'message', id: 'm1', role: 'agent', text: 'Run the suite before you commit.', streaming: false }],
      },
    });
  });
  afterEach(() => guest.detach());

  it('copies a mouse selection in the child plan instead of handing focus back to its composer', () => {
    const composer = () => screen.getByLabelText('Message subplanner') as HTMLTextAreaElement;
    composer().focus();
    expect(document.activeElement).toBe(composer());
    const container = () => document.querySelector('.child-plan-scroll') as HTMLElement;
    const node = firstText(document.querySelector('.child-plan-view .chat-msg-content p'));
    expect(mouseSelect(node)).toBe('Run the suite before you commit.');

    const notPrevented = press(CHORDS[0][1]);

    expect({ nativeCopyPrevented: !notPrevented, workbenchCopies: guest.workbenchCopies, execCommands: copyModel.copied.length })
      .toEqual({ nativeCopyPrevented: true, workbenchCopies: 1, execCommands: 1 });
    const [copy] = copyModel.copied;
    expect(copy.active).not.toBe(composer());
    expect(copy.active).toBe(container());
    expect(copy.clipboard).toBe('Run the suite before you commit.');
    expect(container().getAttribute('tabindex')).toBe('-1');
    expect(container().tabIndex).toBe(-1);
  });
});
