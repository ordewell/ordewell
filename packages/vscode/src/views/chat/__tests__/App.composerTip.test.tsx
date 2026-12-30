import React from 'react';
import { describe, it, expect, beforeEach } from 'vitest';
import { render, fireEvent, screen } from '@testing-library/react';
import type { SessionMessage } from '@ordewell/core';
import App from '../App';
import { hostBridge, post as send } from './hostBridge';

const TURN = 'turn-1';
const turnStarted: SessionMessage = { type: 'planner_turn_started', turnId: TURN, prompt: 'plan it' };
const turnEnded: SessionMessage = { type: 'planner_turn_ended', turnId: TURN, outcome: 'ask' };
const askedAQuestion: SessionMessage = { type: 'planner_message', content: 'Which database should I use?', timestamp: '2026-11-01T00:00:00.000Z', turnId: TURN };
const usage: SessionMessage = {
  type: 'planner_usage', turnId: TURN, totals: { inputTokens: 1_234, outputTokens: 56 },
  contextFill: { usedTokens: 700, windowTokens: 10_000 },
};
const planWithTask = {
  tasks: [{
    id: 't1', order: 1, title: 'Add rate limiting', description: '', type: 'ai' as const,
    status: 'pending' as const, dependencies: [], subtasks: [], assignedRunner: 'claude-code',
    taskMode: 'build',
  }],
  generatedAt: '2026-11-01T00:00:00.000Z',
  status: 'draft' as const,
  runners: ['claude-code'],
  lastUpdated: '2026-11-01T00:00:00.000Z',
};

const placeholder = () => (document.querySelector('.chat-input-row textarea') as HTMLTextAreaElement).placeholder;
const REPLY = 'Reply to the planner';

const INVITATION = 'Describe what you want to build, or type / for commands';
const merged = () => send({ type: 'lastGoal', last: { sessionId: 's0', goal: 'Add search', done: 1, total: 1, passed: true, merge: 'merged' } });

// An idle planner chat invites a goal, and shows a command tip (#137) once a run
// has been merged here; a placeholder that says what is happening now stays.
describe('the planner chat composer tip', () => {
  let host: ReturnType<typeof hostBridge>;
  beforeEach(() => {
    render(<App />);
    host = hostBridge();
  });

  it('invites a goal in a new, empty planner chat, and shows a tip once a run was merged', () => {
    expect(placeholder()).toBe(INVITATION);
    merged();
    expect(placeholder()).toBe('Tip: Use /allowlist to limit which models the planner assigns per runner.');
  });

  it('keeps the queue instruction while a planner turn runs, and shows a tip again once it ends', () => {
    merged();
    host.session(turnStarted);
    expect(placeholder()).toBe('Queue a message for when the planner is done...');
    host.session(turnEnded);
    expect(placeholder()).toMatch(/^Tip: Use \//);
  });

  it('keeps the reply cue when the planner has just spoken, with no tip while it waits for the answer', () => {
    merged();
    host.session(turnStarted, askedAQuestion, turnEnded);
    expect(placeholder()).toBe(REPLY);
    // Said once: no line under the box repeats it.
    expect(screen.queryByText(REPLY, { ignore: '.visually-hidden' })).toBeNull();
    expect(document.querySelector('.chat-input-row textarea')).toHaveAccessibleDescription(REPLY);
  });

  it('keeps the reply cue when the turn reports usage last, as a real turn does', () => {
    host.session(turnStarted, askedAQuestion, usage, turnEnded);
    expect(placeholder()).toBe(REPLY);
    expect(document.querySelector('.chat-input-row textarea')).toHaveAccessibleDescription(REPLY);
  });

  it('drops the reply cue as soon as the user starts typing', () => {
    host.session(turnStarted, askedAQuestion, turnEnded);
    const field = document.querySelector('.chat-input-row textarea') as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: 'Postgres' } });
    expect(field).toHaveAccessibleDescription('');
  });

  it('shows no reply cue during the next turn or after the user has spoken again', () => {
    merged();
    host.session(turnStarted, askedAQuestion, usage, turnEnded);
    expect(placeholder()).toBe(REPLY);
    host.session({ type: 'planner_turn_started', turnId: 'turn-2', prompt: 'Postgres' });
    expect(placeholder()).toBe('Queue a message for when the planner is done...');
    host.session({ type: 'planner_turn_ended', turnId: 'turn-2', outcome: 'error' });
    expect(placeholder()).toMatch(/^Tip: Use \//);
  });

  it('invites a change to the plan once one is drafted, and no longer once it has run', () => {
    merged();
    host.session(turnStarted, askedAQuestion, usage, turnEnded);
    expect(placeholder()).toBe(REPLY);
    send({ type: 'planUpdated', plan: planWithTask });
    expect(placeholder()).toBe('Change the plan?');
    send({ type: 'planUpdated', plan: { ...planWithTask, tasks: [{ ...planWithTask.tasks[0], status: 'completed' as const }] } });
    expect(placeholder()).toMatch(/^Tip: Use \//);
  });
});
