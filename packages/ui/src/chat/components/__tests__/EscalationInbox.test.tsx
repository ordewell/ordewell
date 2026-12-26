import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Escalation } from '@ordewell/core';
import EscalationInbox from '../EscalationInbox';
import type { EscalationAnswers } from '../escalationAnswers';

afterEach(cleanup);

const APPROVAL: Escalation = {
  id: 'approval:t2:1:a1',
  kind: 'approval',
  task: { id: 't2', ref: '#2', title: 'Add SAML callback route' },
  attempt: 1,
  approval: 'a1',
  reason: 'Its runner asks: npm i saml2-js',
  options: [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny', note: 'optional' }],
};

const GUIDE: NonNullable<Escalation['guide']> = {
  why: '#2 "Add SAML callback route" is paused: its runner wants to do something that needs your permission first.',
  recommended: { option: 'deny', reason: 'Installing a package is easy to undo only before it runs.' },
  effects: {
    allow: 'Lets the runner install the package, this once.',
    deny: 'Refuses it. The runner is told no and carries on without it.',
  },
  afterwards: { byItself: true, text: 'The run carries on by itself once you answer.' },
};

function answers(over: Partial<EscalationAnswers> = {}): EscalationAnswers {
  return { sending: new Map(), refusals: [], answer: vi.fn(), dismiss: vi.fn(), ...over };
}

function inbox(escalations: Escalation[]) {
  return render(<EscalationInbox escalations={escalations} answers={answers()} open onToggle={() => {}} onOpenTask={() => {}} />);
}

describe('an escalation without a guide (an older daemon)', () => {
  it('renders as it always did: the reason, and the options named as before, with nothing about a guide', () => {
    const { container } = inbox([APPROVAL]);
    expect(screen.getByText('Its runner asks: npm i saml2-js')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Allow: #2 Add SAML callback route' }).textContent).toBe('Allow');
    expect(container.querySelector('details')).toBeNull();
  });
});

describe('a runner that waits for a reply', () => {
  const asks: Escalation = { ...APPROVAL, id: 'input:t2:1', kind: 'input', approval: undefined, reason: 'Waiting for your input.', options: [{ id: 'reply', label: 'Reply', note: 'required' }], guide: { ...GUIDE, brief: true, why: 'It waits for your reply.' } };

  it('shows its question in place of the sentence, the whole of it under Details, as text alone', () => {
    const ask = '<img src=x onerror=alert(1)> ![x](https://evil.example/p.png) https://evil.example?\nA or B?';
    const { container } = inbox([{ ...asks, question: { ask, whole: `First.\n${ask}` } }]);
    expect(container.querySelector('.escalation-question')?.textContent).toBe(ask);
    expect(container.querySelector('details .escalation-guide-more')?.textContent).toBe(`First.\n${ask}`);
    expect(container.querySelector('img, a, iframe')).toBeNull();
    expect(container.textContent).not.toContain('Waiting for your input.');
  });

  it('keeps the question, all of it, beside a refused answer and the note that is back in its form', () => {
    const asked = { ...asks, question: { ask: 'A or B?', whole: 'B drops the table.\nA or B?' } };
    const reply = asks.options[0];
    let kept = '';
    const draft = { read: () => kept, write: (text: string) => { kept = text; } };
    const draw = (refusals: EscalationAnswers['refusals']) => <EscalationInbox escalations={[asked]} answers={answers({ refusals })} open onToggle={() => {}} onOpenTask={() => {}} onOpenPlan={() => {}} kept={draft} />;
    const { container, rerender } = render(draw([]));
    fireEvent.click(screen.getByRole('button', { name: /^Reply:/ }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'A, because' } });
    fireEvent.click(screen.getByRole('button', { name: 'Reply' }));
    rerender(draw([{ key: 1, escalationId: asks.id, option: reply, title: 'Reply: #2', message: 'The computer is away.' }]));

    const card = container.querySelector('.escalation-entry')!;
    expect(card.querySelector('.escalation-question')?.textContent).toBe('A or B?');
    expect(card.querySelector('[role="alert"]')?.textContent).toContain('The computer is away.');
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('A, because');
    // The form is open by itself, and Cancel would take the note: the rest of the question has to be readable beside it.
    expect(card.querySelector('details .escalation-guide-more')?.textContent).toBe('B drops the table.\nA or B?');
    expect(kept).not.toContain('drops the table');
  });

  it('reads a question in the direction it is written in', () => {
    const { container } = inbox([{ ...asks, question: { ask: 'أي قاعدة بيانات تريد؟' } }]);
    expect(container.querySelector('.escalation-question')?.getAttribute('dir')).toBe('auto');
  });

  it('says today\'s sentence from a daemon that sends no question', () => {
    inbox([asks]);
    expect(screen.getByText('Waiting for your input.')).toBeTruthy();
  });
});

describe('an escalation with a guide', () => {
  const guided = { ...APPROVAL, guide: GUIDE };

  it('shows the request and the buttons by name, and nothing else until Details is opened', () => {
    const { container } = inbox([guided]);
    const details = container.querySelector('details') as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(details.querySelector('summary')!.textContent).toBe('Details');
    details.remove();
    container.querySelector('[hidden]:not(.escalation-inbox-body)')!.remove();
    // What would run is read before it is allowed, so it is never behind Details.
    expect(container.querySelector('li')!.textContent).toBe('#2 Add SAML callback routeOpen taskIts runner asks: npm i saml2-jsAllowDeny');
  });

  it('fills the advised button and describes it by the reason, keeping its name alone on it', () => {
    inbox([guided]);
    const deny = screen.getByRole('button', { name: 'Deny: #2 Add SAML callback route' });
    const allow = screen.getByRole('button', { name: 'Allow: #2 Add SAML callback route' });
    expect(deny.textContent).toBe('Deny');
    expect(deny.className).toContain('escalation-option-recommended');
    expect(allow.className).not.toContain('escalation-option-recommended');
    const advice = document.getElementById(deny.getAttribute('aria-describedby')!)!;
    expect(advice.textContent).toBe(`Advised: ${GUIDE.recommended.reason} ${GUIDE.effects.deny}`);
    // A browser reads nothing out of a closed disclosure.
    expect(advice.closest('details')).toBeNull();
    expect(allow.getAttribute('aria-describedby')).toBeNull();
  });

  it('says a failure in one line, with its output under Details', () => {
    const { container } = inbox([{ ...guided, kind: 'failed', options: [{ id: 'retry', label: 'Retry' }], reason: 'It exited with code 1.\n\nThe end of its error output:\nboom', guide: { ...GUIDE, brief: true, why: 'It exited with code 1. 2 tasks wait on it.', recommended: { option: null, reason: 'Read it.' }, effects: { retry: 'Starts over.' } } }]);
    expect(container.querySelector('.escalation-entry-reason')!.textContent).toBe('It exited with code 1. 2 tasks wait on it.');
    expect(container.querySelector('details')!.textContent).toContain('The end of its error output:\nboom');
    expect(container.querySelector('.escalation-option-recommended')).toBeNull();
  });

  it('asks for nothing while the planner is on a failure, and keeps its answers under Details', () => {
    const { container } = inbox([{ ...guided, kind: 'failed', withPlanner: true }]);
    expect(screen.getByText('The planner is on it.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'With the planner' })).toBeTruthy();
    const buttons = [...container.querySelectorAll('.escalation-entry-actions button')];
    expect(buttons.map((b) => b.textContent)).toEqual(['Allow', 'Deny']);
    expect(buttons.every((b) => b.closest('details') !== null)).toBe(true);
  });

  it('gives each button its effect as a tooltip', () => {
    inbox([guided]);
    expect(screen.getByRole('button', { name: 'Allow: #2 Add SAML callback route' }).getAttribute('title')).toBe(GUIDE.effects.allow);
    expect(screen.getByRole('button', { name: 'Deny: #2 Add SAML callback route' }).getAttribute('title')).toBe(GUIDE.effects.deny);
  });

  it('lists each option\'s effect and what happens next under Details', () => {
    const text = inbox([guided]).container.querySelector('details')!.textContent!;
    for (const part of ['Allow', GUIDE.effects.allow!, 'Deny', GUIDE.effects.deny!, GUIDE.afterwards.text]) expect(text).toContain(part);
  });

  it('still answers through the same option when the recommended button is pressed', () => {
    const answer = vi.fn();
    render(<EscalationInbox escalations={[guided]} answers={answers({ answer })} open onToggle={() => {}} onOpenTask={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Allow: #2 Add SAML callback route' }));
    expect(answer).toHaveBeenCalledWith(guided, guided.options[0], '', false);
  });

  it('leaves out the guide\'s options and effects while an answer is in flight, keeping what it asks', () => {
    render(<EscalationInbox escalations={[guided]} answers={answers({ sending: new Map([[guided.id, 'Allow']]) })} open onToggle={() => {}} onOpenTask={() => {}} />);
    expect(screen.getByText(APPROVAL.reason)).toBeTruthy();
    expect(screen.queryByText('Details')).toBeNull();
  });
});
