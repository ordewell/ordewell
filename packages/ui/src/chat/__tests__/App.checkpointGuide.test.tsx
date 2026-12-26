import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Escalation, EscalationGuide } from '@ordewell/core';
import App from '../../test/ChatApp';
import { post } from './webview';

/**
 * The checkpoint card draws Approve and Reject, so it shows only the guide
 * written for those (#505): a checkpoint reloaded with no runner to hear it
 * keeps its question, but its escalation offers a fresh start instead.
 */

const task = { id: 't1', title: 'Import ledger', type: 'ai', status: 'awaiting_user', awaitingReason: 'checkpoint', checkpoint: 'Round half up?', subtasks: [] };
const plan = { tasks: [{ id: 't1', order: 1, title: 'Import ledger', description: '', type: 'ai', status: 'pending', dependencies: [], subtasks: [], assignedRunner: 'claude-code', taskMode: 'build' }], generatedAt: new Date().toISOString(), status: 'draft' as const, runners: ['claude-code'], lastUpdated: new Date().toISOString() };

const ended: EscalationGuide = {
  why: '#1 "Import ledger" stopped at a checkpoint, and its runner is gone, so nothing can hear an answer now. It waits for you to start it again or set it aside.',
  recommended: { option: 'continue', reason: 'It keeps what it already did.' },
  effects: { continue: 'Starts it again in its saved session with your message, so it keeps what it already did.', retry: 'Starts a fresh attempt.', skip: 'Sets it aside.', complete: 'Records it as done.' },
  afterwards: { byItself: true, text: 'Once you answer, the run carries on by itself.' },
};
const live: EscalationGuide = {
  why: '#1 "Import ledger" reached a checkpoint and asks you a question before it goes on. It waits for your answer.',
  recommended: { option: null, reason: 'Only you can judge the answer to its question.' },
  effects: { approve: 'Answers yes, and the task goes on from its checkpoint.', reject: 'Answers no.' },
  afterwards: { byItself: true, text: 'Once you answer, the run carries on by itself.' },
};
const escalation = (guide: EscalationGuide, options: Escalation['options']): Escalation => ({
  id: 'checkpoint:t1:1', kind: 'checkpoint', task: { id: 't1', ref: '#1', title: 'Import ledger' }, attempt: 1, reason: 'It asks: Round half up?', options, guide,
});

function shown(entry: Escalation): string {
  render(<App />);
  post({ type: 'planUpdated', plan } as never);
  post({ type: 'runView', view: { tasks: [task], runMerge: null, handoff: null, mergeResult: null, escalations: [entry] } } as never);
  fireEvent.click(screen.getByRole('button', { name: 'Answer Import ledger' }));
  return document.querySelector('.checkpoint-panel')?.textContent ?? '';
}

describe('the guide on the checkpoint card', () => {
  afterEach(cleanup);

  it('leaves out the guide of a checkpoint no runner hears, whose options are not the card\'s', () => {
    const card = shown(escalation(ended, [{ id: 'continue', label: 'Continue' }, { id: 'retry', label: 'Retry' }, { id: 'skip', label: 'Skip' }, { id: 'complete', label: 'Mark complete' }]));
    expect(card).toContain('Round half up?');
    expect(card).not.toContain(ended.afterwards.text);
    expect(card).not.toContain('It keeps what it already did.');
  });

  it('shows the guide of a checkpoint that offers Approve', () => {
    expect(shown(escalation(live, [{ id: 'approve', label: 'Approve' }, { id: 'reject', label: 'Reject' }]))).toContain(live.afterwards.text);
  });
});
