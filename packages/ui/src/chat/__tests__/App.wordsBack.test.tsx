import React from 'react';
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';
import App from '../../test/ChatApp';
import { api, post } from './webview';

const task = (id: string, order: number, title: string, status = 'in_progress') => ({
  id, order, title, description: '', type: 'ai' as const, status: status as 'in_progress',
  dependencies: [], subtasks: [], assignedRunner: 'claude-code', taskMode: 'build',
});
const plan = (...tasks: ReturnType<typeof task>[]) => ({
  tasks, generatedAt: new Date().toISOString(), status: 'running' as const,
  runners: ['claude-code'], lastUpdated: new Date().toISOString(),
});
const BOTH = [task('t1', 1, 'First task'), task('t2', 2, 'Second task')];

const card = (title: string) => act(() => { fireEvent.click(screen.getByText(title)); });
const box = () => document.querySelector<HTMLTextAreaElement>('.task-message-input');
const type = (value: string) => fireEvent.change(box()!, { target: { value } });
const press = () => act(() => { fireEvent.click(document.querySelector('.task-message-send')!); });
const send = (value: string) => { type(value); press(); };
const refused = (taskId: string, text: string) => post({ type: 'wordsBack', box: 'message', taskId, text });
const sends = () => api.post.mock.calls.filter(([m]) => (m as { type: string }).type.startsWith('sendTaskMessage'));

describe('words a task card could not send', () => {
  beforeEach(() => {
    render(<App />);
    post({ type: 'planUpdated', plan: plan(...BOTH) });
    card('First task');
    api.post.mockClear();
  });

  it('come back into its box, and are not sent again by themselves', () => {
    send('use Postgres');
    expect(box()!.value).toBe('');
    refused('t1', 'use Postgres');
    expect(box()!.value).toBe('use Postgres');
    expect(sends()).toHaveLength(1);
  });

  it('come with why they were refused, said in the box until something is typed there', () => {
    send('use Postgres');
    post({ type: 'wordsBack', box: 'message', taskId: 't1', text: 'use Postgres', refused: 'Task #1 is at a checkpoint.' });
    expect(box()!.closest('.task-message-box')!.querySelector('[role="alert"]')?.textContent).toBe('Task #1 is at a checkpoint.');
    expect(document.querySelector('.error-state')).toBeNull();
    type('use SQLite');
    expect(screen.queryByText('Task #1 is at a checkpoint.')).toBeNull();
  });

  it('leave newer words in the box alone', () => {
    send('use Postgres');
    type('no, SQLite');
    refused('t1', 'use Postgres');
    expect(box()!.value).toBe('no, SQLite');
  });

  it('wait for a card that was folded meanwhile', () => {
    send('use Postgres');
    card('First task');
    expect(box()).toBeNull();
    refused('t1', 'use Postgres');
    card('First task');
    expect(box()!.value).toBe('use Postgres');
  });

  it('stay readable once the task takes no more messages', () => {
    send('use Postgres');
    post({ type: 'planUpdated', plan: plan(task('t1', 1, 'First task', 'completed'), BOTH[1]) });
    expect(box()).toBeNull();
    refused('t1', 'use Postgres');
    expect(box()!.value).toBe('use Postgres');
    type('');
    expect(box()).toBeNull();
  });

  it('never land in another task\'s box', () => {
    send('use Postgres');
    card('Second task');
    refused('t1', 'use Postgres');
    expect(box()!.value).toBe('');
    card('First task');
    expect(box()!.value).toBe('use Postgres');
  });

  it.each([
    ['another session is opened', () => post({ type: 'restoreChat' })],
    ['a new session starts', () => post({ type: 'setState', state: 'empty' })],
  ])('are let go of when %s, whose tasks have the same ids', (_what, leave) => {
    send('use Postgres');
    refused('t1', 'use Postgres');
    leave();
    post({ type: 'planUpdated', plan: plan(...BOTH) });
    if (!box()) card('First task');
    expect(box()!.value).toBe('');
  });
});

const draftPlan = () => ({
  ...plan(...BOTH.map((t) => ({ ...t, status: 'pending' as 'in_progress', prompt: `Do the ${t.title}.` }))),
  status: 'draft' as const,
});

const addButton = () => screen.queryByRole('button', { name: '+ Add task' });
const title = () => document.querySelector<HTMLInputElement>('.task-add-title');
const newPrompt = () => document.querySelector<HTMLTextAreaElement>('.task-add-form .task-prompt-textarea');
const addTask = (name: string, prompt: string) => {
  act(() => { fireEvent.click(addButton()!); });
  fireEvent.change(title()!, { target: { value: name } });
  fireEvent.change(newPrompt()!, { target: { value: prompt } });
  act(() => { fireEvent.click(screen.getByRole('button', { name: 'Add task' })); });
};
const refusedTask = (name: string, prompt: string) => post({ type: 'wordsBack', box: 'newTask', draft: { title: name, prompt, dependencies: ['t1'] } });
const posted = (type: string) => api.post.mock.calls.filter(([m]) => (m as { type: string }).type === type);

describe('a new task that was not added', () => {
  beforeEach(() => {
    render(<App />);
    post({ type: 'planUpdated', plan: draftPlan() });
    api.post.mockClear();
  });

  it('is back in the form, with what it was to depend on, and is not added again by itself', () => {
    addTask('Docs', 'Write them.');
    expect(title()).toBeNull();
    refusedTask('Docs', 'Write them.');
    expect([title()!.value, newPrompt()!.value]).toEqual(['Docs', 'Write them.']);
    expect(posted('addTask')).toHaveLength(1);
    act(() => { fireEvent.click(screen.getByRole('button', { name: 'Add task' })); });
    expect(posted('addTask')[1][0]).toMatchObject({ draft: { title: 'Docs', prompt: 'Write them.', dependencies: ['t1'] } });
    expect(title()).toBeNull();
  });

  it('leaves a form typed into since alone', () => {
    addTask('Docs', 'Write them.');
    act(() => { fireEvent.click(addButton()!); });
    fireEvent.change(title()!, { target: { value: 'Tests' } });
    refusedTask('Docs', 'Write them.');
    expect(title()!.value).toBe('Tests');
  });

  it('is shown even where no task can be added now', () => {
    addTask('Docs', 'Write them.');
    post({ type: 'planUpdated', plan: { ...draftPlan(), status: 'running' as const } });
    post({ type: 'setState', state: 'planExecution' });
    expect(addButton()).toBeNull();
    refusedTask('Docs', 'Write them.');
    expect(title()!.value).toBe('Docs');
  });
});

const editor = () => document.querySelector<HTMLTextAreaElement>('.task-fold-prompt .task-prompt-textarea');
const editPrompt = (value: string) => {
  act(() => { fireEvent.click(screen.getByRole('button', { name: /^Edit task prompt/ })); });
  fireEvent.change(editor()!, { target: { value } });
  act(() => { fireEvent.keyDown(editor()!, { key: 'Enter', ctrlKey: true }); });
};
const refusedPrompt = (text: string) => post({ type: 'wordsBack', box: 'prompt', taskId: 't1', text });

describe('a prompt edit that was not saved', () => {
  beforeEach(() => {
    render(<App />);
    post({ type: 'planUpdated', plan: draftPlan() });
    card('First task');
    act(() => { fireEvent.click(screen.getByRole('button', { name: /^Prompt/ })); });
    api.post.mockClear();
  });

  it('is back in its editor, which saves it only when asked', () => {
    editPrompt('Parse YAML too.');
    post({ type: 'planUpdated', plan: draftPlan() });
    refusedPrompt('Parse YAML too.');
    expect(editor()!.value).toBe('Parse YAML too.');
    expect(document.activeElement).not.toBe(editor());
    act(() => { fireEvent.blur(editor()!); });
    expect(editor()!.value).toBe('Parse YAML too.');
    expect(posted('editTask')).toHaveLength(1);
    act(() => { fireEvent.mouseDown(screen.getByRole('button', { name: 'Save' })); });
    expect(posted('editTask')[1][0]).toMatchObject({ taskId: 't1', edit: { kind: 'prompt', prompt: 'Parse YAML too.' } });
    expect(editor()).toBeNull();
  });

  it('is saved on asking even where the card still shows it as if it had landed', () => {
    editPrompt('Parse YAML too.');
    refusedPrompt('Parse YAML too.');
    act(() => { fireEvent.keyDown(editor()!, { key: 'Enter', ctrlKey: true }); });
    expect(posted('editTask')).toHaveLength(2);
  });

  it('is dropped by Esc', () => {
    editPrompt('Parse YAML too.');
    post({ type: 'planUpdated', plan: draftPlan() });
    refusedPrompt('Parse YAML too.');
    act(() => { fireEvent.keyDown(editor()!, { key: 'Escape' }); });
    expect(editor()).toBeNull();
    expect(screen.getByRole('button', { name: 'Edit task prompt: Do the First task.' })).toBeTruthy();
  });

  it('leaves an editor changed since alone', () => {
    editPrompt('Parse YAML too.');
    post({ type: 'planUpdated', plan: draftPlan() });
    act(() => { fireEvent.click(screen.getByRole('button', { name: /^Edit task prompt/ })); });
    fireEvent.change(editor()!, { target: { value: 'Parse TOML.' } });
    refusedPrompt('Parse YAML too.');
    expect(editor()!.value).toBe('Parse TOML.');
    act(() => { fireEvent.keyDown(editor()!, { key: 'Escape' }); });
    expect(editor()).toBeNull();
  });

  it('waits for a folded card, and stays readable once the task has started', () => {
    editPrompt('Parse YAML too.');
    card('First task');
    post({ type: 'planUpdated', plan: plan({ ...task('t1', 1, 'First task'), ...{ prompt: 'Do the First task.' } }, BOTH[1]) });
    refusedPrompt('Parse YAML too.');
    card('First task');
    expect(editor()!.value).toBe('Parse YAML too.');
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    act(() => { fireEvent.click(screen.getByRole('button', { name: 'Discard' })); });
    expect(editor()).toBeNull();
  });
});
