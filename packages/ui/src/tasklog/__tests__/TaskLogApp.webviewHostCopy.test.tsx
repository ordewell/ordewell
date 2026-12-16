import React from 'react';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { render, act } from '@testing-library/react';
import { EMPTY_TASK_LOG, EMPTY_TASK_LOG_FOLLOW, taskLogHeaderView, type AttemptUsage, type DisplayBlock } from '@ordewell/core';
import TaskLogApp from '../../test/TaskLogApp';
import type { HostToTaskLog, TaskLogStatus } from '../../shared/taskLogProtocol';
import { CHORDS, firstText, installExecCommand, installGuest, mouseSelect, press, type CopyModel, type Guest } from '../../test/webviewCopy';

function send(msg: HostToTaskLog): void {
  act(() => { window.dispatchEvent(new MessageEvent('message', { data: msg })); });
}

function status(attemptUsage: AttemptUsage[] = []): TaskLogStatus {
  const follow = { ...EMPTY_TASK_LOG_FOLLOW, view: { ...EMPTY_TASK_LOG, working: true }, attempts: [1], attempt: 1 };
  return {
    taskId: 't1', order: 1, title: 'Parse JSON', runner: 'claude-code',
    header: taskLogHeaderView({ status: 'in_progress', resumeAt: null, continuable: false, attemptUsage }, follow, 0, 1),
    queued: [], attempts: [1], attempt: 1,
  };
}

const agent = (text: string): DisplayBlock => ({ type: 'message', id: 'b1', role: 'agent', text, streaming: false });

describe('VS Code 1.143 webview copy route in a task log', () => {
  let guest: Guest;
  let copyModel: CopyModel;

  beforeEach(() => {
    copyModel = installExecCommand();
    guest = installGuest('1.143.1');
    render(<TaskLogApp />);
    send({ type: 'init', status: status(), blocks: [agent('Run the suite before you commit.')] });
  });
  afterEach(() => guest.detach());

  it.each(CHORDS)('%s after the composer had focus copies the mouse selection, not the composer', (_chord, init) => {
    const composer = () => document.querySelector('.task-log-input') as HTMLTextAreaElement;
    composer().focus();
    expect(document.activeElement).toBe(composer());

    const node = firstText(document.querySelector('.task-log-body .chat-msg-content p'));
    expect(mouseSelect(node)).toBe('Run the suite before you commit.');

    const notPrevented = press(init);

    expect({ nativeCopyPrevented: !notPrevented, workbenchCopies: guest.workbenchCopies, execCommands: copyModel.copied.length })
      .toEqual({ nativeCopyPrevented: true, workbenchCopies: 1, execCommands: 1 });
    const [copy] = copyModel.copied;
    expect(copy.active).not.toBe(composer());
    expect(copy.active).toBe(document.querySelector('.task-log-body'));
    expect(copy.clipboard).toBe('Run the suite before you commit.');
  });

  it('keeps header and usage footer selections on the container, not a tab stop', () => {
    const usage: AttemptUsage = {
      attempt: 1, runner: 'claude-code', startedAt: '', wallTimeMs: 0,
      totals: { inputTokens: 36_000 }, byModel: [],
      lastPromptTokens: 36_000, contextWindow: 200_000,
    };
    send({ type: 'init', status: status([usage]), blocks: [agent('Run the suite before you commit.')] });
    const composer = () => document.querySelector('.task-log-input') as HTMLTextAreaElement;
    const container = () => document.querySelector('.task-log-container') as HTMLElement;
    const surfaces = [
      { node: () => firstText(document.querySelector('.task-log-header .task-log-runner')), expected: 'Claude Code' },
      { node: () => firstText(document.querySelector('.usage-line-measures')), expected: 'ctx 36k (18%)' },
    ];

    for (const surface of surfaces) {
      composer().focus();
      expect(document.activeElement).toBe(composer());
      expect(mouseSelect(surface.node())).toBe(surface.expected);
      expect(document.activeElement).toBe(container());
      press(CHORDS[0][1]);
      const copy = copyModel.copied[copyModel.copied.length - 1];
      expect({ active: copy.active, clipboard: copy.clipboard }).toEqual({ active: container(), clipboard: surface.expected });
    }
    expect(container().getAttribute('tabindex')).toBe('-1');
    expect(container().tabIndex).toBe(-1);
    const body = document.querySelector('.task-log-body') as HTMLElement;
    expect(body.getAttribute('tabindex')).toBe('-1');
    expect(body.tabIndex).toBe(-1);
  });
});
