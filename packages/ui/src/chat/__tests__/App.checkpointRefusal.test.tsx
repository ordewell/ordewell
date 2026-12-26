import React from 'react';
import { describe, it, expect } from 'vitest';
import { render, fireEvent, screen } from '@testing-library/react';
import App from '../../test/ChatApp';
import { lastAnswerId, post as send, hostOffersDelegation } from './webview';

const task = { id: 'd1', title: 'Import ledger', type: 'delegated', status: 'awaiting_user', awaitingReason: 'checkpoint', checkpoint: 'Round half up or to even?', subtasks: [] };
const view = { type: 'runView' as const, view: { tasks: [task], runMerge: null, handoff: null, mergeResult: null } };
const plan = { tasks: [{ id: 'd1', order: 1, title: 'Import ledger', description: '', type: 'ai', status: 'pending', dependencies: [], subtasks: [], assignedRunner: 'claude-code', taskMode: 'build' }], generatedAt: new Date().toISOString(), status: 'draft' as const, runners: ['claude-code'], lastUpdated: new Date().toISOString() };

const openForm = () => fireEvent.click(screen.getByRole('button', { name: 'Answer Import ledger' }));
function asked() {
  render(<App />); hostOffersDelegation();
  send({ type: 'planUpdated', plan } as never);
  send(view as never);
  openForm();
}
const card = () => document.querySelector('.checkpoint-panel');
const refusal = (answerId = lastAnswerId()) => ({ type: 'checkpointResult', answerId, error: 'The budget is spent.' });
const approve = () => fireEvent.click(document.querySelector('.checkpoint-approve-btn')!);

describe('a refused answer to the root checkpoint', () => {
  it('brings the card back with the words and the raise that were typed', () => {
    asked();
    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'Half up.' } });
    fireEvent.change(screen.getByLabelText(/Raise its budget/), { target: { value: '700000' } });
    approve();
    expect(card()).toBeNull();

    send(refusal() as never);

    expect(card()).not.toBeNull();
    expect(screen.getByLabelText('Your answer')).toHaveValue('Half up.');
    expect(screen.getByLabelText(/Raise its budget/)).toHaveValue('700000');
  });

  it('brings back an open rejection with its reason', () => {
    asked();
    fireEvent.click(document.querySelector('.checkpoint-reject-btn')!);
    fireEvent.change(screen.getByPlaceholderText(/Why are you rejecting/), { target: { value: 'Wrong rounding.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send Rejection' }));
    expect(card()).toBeNull();

    send(refusal() as never);

    expect(screen.getByPlaceholderText(/Why are you rejecting/)).toHaveValue('Wrong rounding.');
  });

  it('says on the row why the answer was not taken, until it is given again', () => {
    asked();
    approve();
    send(refusal() as never);
    const row = document.querySelector<HTMLElement>('[data-task-id="d1"]')!;
    expect(row.textContent).toContain('Not answered: The budget is spent.');
    approve();
    expect(row.textContent).not.toContain('The budget is spent.');
  });

  it('opens on a refusal even where the person had closed the form, or answered in the open card', () => {
    asked();
    openForm();
    expect(card()).toBeNull();
    fireEvent.click(document.querySelector('.task-heading')!);
    approve();
    fireEvent.click(document.querySelector('.task-heading')!);
    expect(card()).toBeNull();
    send(refusal() as never);
    expect(card()).not.toBeNull();
    expect(screen.getByRole('alert').textContent).toContain('The budget is spent.');
  });

  it('keeps every answered question shut until the run moves on, not only the first', () => {
    render(<App />);
    const two = [task, { ...task, id: 'd2', title: 'Export ledger', checkpoint: 'Which format?' }];
    send({ type: 'planUpdated', plan: { ...plan, tasks: [plan.tasks[0], { ...plan.tasks[0], id: 'd2', order: 2, title: 'Export ledger' }] } } as never);
    send({ type: 'runView', view: { ...view.view, tasks: two } } as never);
    for (const title of ['Export ledger', 'Import ledger']) {
      fireEvent.click(screen.getByRole('button', { name: `Answer ${title}` }));
      approve();
      send({ type: 'checkpointResult', answerId: lastAnswerId() } as never);
      expect(screen.queryByRole('button', { name: `Answer ${title}` })).toBeNull();
    }
    send({ type: 'runView', view: { ...view.view, tasks: [{ ...two[0], status: 'in_progress' }, { ...two[1], checkpoint: 'Which folder?' }] } } as never);
    expect(screen.getByRole('button', { name: 'Answer Export ledger' })).toBeTruthy();
  });

  it('leaves the focus on the row that was answered', () => {
    asked();
    document.querySelector<HTMLElement>('.checkpoint-approve-btn')!.focus();
    approve();
    expect(document.activeElement?.closest<HTMLElement>('[data-task-id]')?.dataset.taskId).toBe('d1');
  });

  it('lists refused words over the plan alone too, once their question has gone', () => {
    render(<App layout="plan" />);
    send({ type: 'planUpdated', plan } as never);
    send(view as never);
    openForm();
    fireEvent.click(document.querySelector('.checkpoint-reject-btn')!);
    fireEvent.change(screen.getByPlaceholderText(/Why are you rejecting/), { target: { value: 'Wrong rounding.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send Rejection' }));
    send({ type: 'runView', view: { ...view.view, tasks: [{ ...task, status: 'in_progress', awaitingReason: undefined, checkpoint: undefined }] } } as never);
    send(refusal() as never);
    const list = screen.getByRole('region', { name: 'Answers not delivered' });
    expect(list.textContent).toContain('Wrong rounding.');
    expect(list.textContent).toContain('The budget is spent.');
  });

  it('stays shut when the run view still carries an answer the host took', () => {
    asked();
    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'Half up.' } });
    approve();
    send(view as never);
    expect(card()).toBeNull();
  });

  it('does not bring back a question that has gone, or one whose answer was not refused', () => {
    asked();
    approve();
    send(refusal('an answer of another page') as never);
    expect(card()).toBeNull();
    send({ type: 'runView', view: { tasks: [], runMerge: null, handoff: null, mergeResult: null } } as never);
    send(refusal() as never);
    expect(card()).toBeNull();
  });

  it('starts a question asked again blank, once the earlier one left', () => {
    asked();
    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'Half up.' } });
    approve();
    send({ type: 'runView', view: { tasks: [], runMerge: null, handoff: null, mergeResult: null } } as never);
    send(view as never);
    expect(screen.getByLabelText('Your answer')).toHaveValue('');
  });
});
