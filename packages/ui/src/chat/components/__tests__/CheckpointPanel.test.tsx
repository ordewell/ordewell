import React from 'react';
import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import CheckpointPanel, { type CheckpointDraft } from '../CheckpointPanel';

const props = {
  taskTitle: 'Add rate limiting',
  pausedAt: Date.now(),
  onApprove: () => {},
  onReject: () => {},
};

function summary(): HTMLElement {
  return document.querySelector('.checkpoint-summary') as HTMLElement;
}

describe('reading a full checkpoint summary', () => {
  it('shows the whole question, which the reader can fold to its first line', () => {
    const text = 'Shipped the endpoint\nand left the tests for later';
    render(<CheckpointPanel {...props} summary={text} />);

    expect(summary().textContent).toBe(text);

    fireEvent.click(screen.getByText('Show less'));
    expect(summary().textContent).toBe('Shipped the endpoint');

    fireEvent.click(screen.getByText('Show full'));
    expect(summary().textContent).toBe(text);
  });

  it('offers no expand control when there is nothing hidden', () => {
    render(<CheckpointPanel {...props} summary="ready for review" />);
    expect(document.querySelector('.checkpoint-summary-toggle')).toBeNull();
  });

  it('never hides the tail of a single overlong line unasked', () => {
    const long = 'x'.repeat(200);
    render(<CheckpointPanel {...props} summary={long} />);

    expect(summary().textContent).toBe(long);

    fireEvent.click(screen.getByText('Show less'));
    expect(summary().textContent!.length).toBe(120);
    expect(summary().textContent!.endsWith('…')).toBe(true);
  });
});

describe('a delegated task\'s question (ADR-0056 M5, M8)', () => {
  const delegated = { ...props, summary: 'Round half up or to even?', delegated: true };

  it('approves with the words typed and a raise of its budget', () => {
    const approved: Array<[string | undefined, number | undefined]> = [];
    render(<CheckpointPanel {...delegated} onApprove={(words, raise) => approved.push([words, raise])} />);

    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'Round half up.' } });
    fireEvent.change(screen.getByLabelText('Raise its budget by (tokens)'), { target: { value: '700000' } });
    fireEvent.click(screen.getByText('Approve & Continue'));

    expect(approved).toEqual([['Round half up.', 700_000]]);
  });

  it('takes words alone as an answer, never as a yes', () => {
    const given: unknown[][] = [];
    render(<CheckpointPanel {...delegated} summary="Drop the old table?" onApprove={(...args) => given.push(['approve', ...args])} onReply={(...args) => given.push(['reply', ...args])} />);
    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'No, keep it.' } });
    expect(screen.queryByText('Approve & Continue')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }));
    expect(given).toEqual([['reply', 'No, keep it.']]);
  });

  it('approves as is with nothing typed', () => {
    const approved: Array<[string | undefined, number | undefined]> = [];
    render(<CheckpointPanel {...delegated} onApprove={(words, raise) => approved.push([words, raise])} />);
    fireEvent.click(screen.getByText('Approve & Continue'));
    expect(approved).toEqual([[undefined, undefined]]);
  });

  it('holds a raise that is not a whole number of tokens back, and says why', () => {
    const approved: unknown[] = [];
    render(<CheckpointPanel {...delegated} onApprove={(...args) => approved.push(args)} />);
    fireEvent.change(screen.getByLabelText('Raise its budget by (tokens)'), { target: { value: '1.5' } });
    expect((screen.getByText('Approve & Continue') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('A raise is a whole number of tokens, 1 or more.')).toBeTruthy();
    expect(approved).toEqual([]);
  });

  it('offers a plain task\'s question no raise', () => {
    render(<CheckpointPanel {...props} summary="ready for review" onReply={() => {}} />);
    expect(screen.queryByLabelText('Raise its budget by (tokens)')).toBeNull();
  });

  it('offers no raise where none can be given, and still takes the answer', () => {
    const approved: unknown[][] = [];
    render(<CheckpointPanel {...props} summary="which rounding?" delegated raisable={false} onApprove={(...args) => approved.push(args)} />);
    expect(screen.queryByLabelText('Raise its budget by (tokens)')).toBeNull();
    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'Floor.' } });
    fireEvent.click(screen.getByText('Approve & Continue'));
    expect(approved).toEqual([['Floor.', undefined]]);
  });
});

describe('a task\'s own question', () => {
  const asked = (on: Partial<React.ComponentProps<typeof CheckpointPanel>> = {}) => {
    const given: unknown[][] = [];
    render(<CheckpointPanel {...props} summary="Which author name?" onApprove={(...args) => given.push(['approve', ...args])} onReply={(...args) => given.push(['reply', ...args])} {...on} />);
    return given;
  };
  const field = () => screen.getByLabelText<HTMLTextAreaElement>('Your answer');

  it('is approved in one click with nothing typed', () => {
    const given = asked();
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Approve & Continue', 'Reject']);
    fireEvent.click(screen.getByText('Approve & Continue'));
    expect(given).toEqual([['approve']]);
  });

  it('takes an answer in words, which is then what the button sends instead of a yes', () => {
    const given = asked();
    fireEvent.change(field(), { target: { value: ' Maria Rossi ' } });
    expect(screen.queryByText('Approve & Continue')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }));
    expect(given).toEqual([['reply', 'Maria Rossi']]);
  });

  it('sends the words on Enter, and nothing where there are none or a line is added', () => {
    const given = asked();
    fireEvent.keyDown(field(), { key: 'Enter' });
    fireEvent.change(field(), { target: { value: 'Maria' } });
    fireEvent.keyDown(field(), { key: 'Enter', shiftKey: true });
    expect(given).toEqual([]);
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(given).toEqual([['reply', 'Maria']]);
  });
});

describe('the question at the person\'s token limit (ADR-0056 M5)', () => {
  it('has its two answers and nothing to type, each given at once', () => {
    const given: unknown[][] = [];
    render(<CheckpointPanel {...props} summary="It reached your limit." delegated atLimit onApprove={(...args) => given.push(['go', ...args])} onReject={(...args) => given.push(['stop', ...args])} />);
    expect(screen.queryByLabelText('Your answer')).toBeNull();
    expect(screen.queryByLabelText('Raise its budget by (tokens)')).toBeNull();
    expect(screen.queryByText('Reject')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    fireEvent.click(screen.getByRole('button', { name: 'Stop here' }));
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(given).toEqual([['go'], ['stop', '']]);
  });

  it('gives nothing left over from another question on it', () => {
    const given: unknown[][] = [];
    render(<CheckpointPanel {...props} summary="It reached your limit." delegated atLimit draft={{ words: 'Round up.', reason: 'no', rejecting: true, raise: 'x' }} onDraft={() => {}} onApprove={(...args) => given.push(args)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(given).toEqual([[]]);
  });
});

describe('a rejection half written', () => {
  const draft = { words: '', reason: 'Not on a Friday', rejecting: true };
  const reason = () => screen.getByPlaceholderText<HTMLTextAreaElement>('Why are you rejecting this checkpoint?');
  const Kept = ({ from }: { from: typeof draft }) => {
    const [held, setHeld] = React.useState<CheckpointDraft>(from);
    return <CheckpointPanel {...props} summary="ready for review" draft={held} onDraft={setHeld} />;
  };

  it('takes no focus when its form is found open, and takes it when it is asked for', () => {
    render(<Kept from={draft} />);
    expect(document.activeElement).not.toBe(reason());
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }));
    expect(document.activeElement).toBe(reason());
  });

  it('goes on from its end', () => {
    render(<Kept from={{ ...draft, rejecting: false }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }));
    expect(reason().selectionStart).toBe('Not on a Friday'.length);
    // Only as it opens: a window that comes back leaves the caret where the person had it.
    reason().setSelectionRange(3, 3);
    reason().blur();
    reason().focus();
    expect(reason().selectionStart).toBe(3);
  });
});

describe('the plain-words guide on a checkpoint (#505)', () => {
  const guide = {
    why: '#3 "Add rate limiting" reached a checkpoint and asks you a question before it goes on. It waits for your answer.',
    recommended: { option: null, reason: 'Only you can judge the answer to its question.' },
    effects: {
      approve: 'Says yes: the task goes on from where it paused.',
      reject: 'Says no, with your reason: the task is told and stops.',
    },
    afterwards: { byItself: true, text: 'The run carries on by itself once you answer.' },
  } as const;

  it('draws nothing of it without a guide', () => {
    render(<CheckpointPanel {...props} summary="ready for review" />);
    expect(document.querySelector('details')).toBeNull();
    expect(screen.getByText('Approve & Continue').getAttribute('title')).toBeNull();
  });

  it('says under Details what each button does and whether the run goes on by itself, and makes neither answer look the safe one', () => {
    render(<CheckpointPanel {...props} summary="ready for review" guide={guide} />);
    expect(screen.getByRole('button', { name: 'Approve & Continue' }).getAttribute('title')).toBe(guide.effects.approve);
    expect(screen.getByRole('button', { name: 'Reject' }).getAttribute('title')).toBe(guide.effects.reject);
    const details = document.querySelector('details') as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(details.textContent).toContain(guide.effects.approve);
    expect(details.textContent).toContain(guide.effects.reject);
    expect(details.textContent).toContain(guide.afterwards.text);
    expect(screen.getByRole('button', { name: 'Approve & Continue' }).className).toBe(screen.getByRole('button', { name: 'Reject' }).className);
  });

  it('fills the advised button and keeps both buttons\' names', () => {
    render(<CheckpointPanel {...props} summary="ready for review" guide={{ ...guide, recommended: { option: 'approve', reason: 'It only asks to go on.' } }} />);
    const approve = screen.getByRole('button', { name: /Approve & Continue/ });
    expect(approve.textContent).toBe('Approve & Continue');
    expect(approve.className).toBe('checkpoint-approve-btn');
    expect(document.getElementById(approve.getAttribute('aria-describedby')!)!.textContent).toContain('It only asks to go on.');
    expect(screen.getByRole('button', { name: 'Reject' }).textContent).toBe('Reject');
  });
});
