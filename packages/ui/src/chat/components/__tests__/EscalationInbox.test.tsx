import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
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
    expect(container.querySelector('.escalation-guide-why')).toBeNull();
    expect(container.querySelector('details')).toBeNull();
    expect(screen.queryByText('Recommended')).toBeNull();
    expect(screen.queryByText('What each choice does')).toBeNull();
  });
});

describe('an escalation with a guide', () => {
  const guided = { ...APPROVAL, guide: GUIDE };

  it('shows the why line and the run-continues line without opening anything', () => {
    inbox([guided]);
    expect(screen.getByText(GUIDE.why)).toBeTruthy();
    expect(screen.getByText(GUIDE.afterwards.text)).toBeTruthy();
  });

  it('marks the recommended option on its button and says why, keeping every button\'s name', () => {
    inbox([guided]);
    const deny = screen.getByRole('button', { name: 'Deny: #2 Add SAML callback route' });
    const allow = screen.getByRole('button', { name: 'Allow: #2 Add SAML callback route' });
    expect(within(deny).getByText('Recommended')).toBeTruthy();
    expect(within(allow).queryByText('Recommended')).toBeNull();
    expect(screen.getByText(GUIDE.recommended.reason, { exact: false })).toBeTruthy();
    // The reason is what the recommended button is described by.
    const describedBy = deny.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)!.textContent).toContain(GUIDE.recommended.reason);
  });

  it('gives each button its effect as a tooltip', () => {
    inbox([guided]);
    expect(screen.getByRole('button', { name: 'Allow: #2 Add SAML callback route' }).getAttribute('title')).toBe(GUIDE.effects.allow);
    expect(screen.getByRole('button', { name: 'Deny: #2 Add SAML callback route' }).getAttribute('title')).toBe(GUIDE.effects.deny);
  });

  it('lists each option\'s effect in a section that opens by keyboard-operable control', () => {
    const { container } = inbox([guided]);
    const details = container.querySelector('details') as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(details.querySelector('summary')!.textContent).toBe('What each choice does');
    const text = details.textContent!;
    expect(text).toContain('Allow');
    expect(text).toContain(GUIDE.effects.allow!);
    expect(text).toContain('Deny');
    expect(text).toContain(GUIDE.effects.deny!);
  });

  it('says so when no option is recommended, and tags no button', () => {
    inbox([{ ...APPROVAL, guide: { ...GUIDE, recommended: { option: null, reason: 'Only you can tell whether this is safe.' } } }]);
    expect(screen.getByText('Only you can tell whether this is safe.', { exact: false })).toBeTruthy();
    expect(screen.getByText(/No recommendation/)).toBeTruthy();
    expect(screen.queryByText('Recommended')).toBeNull();
  });

  it('still answers through the same option when the recommended button is pressed', () => {
    const answer = vi.fn();
    render(<EscalationInbox escalations={[guided]} answers={answers({ answer })} open onToggle={() => {}} onOpenTask={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Allow: #2 Add SAML callback route' }));
    expect(answer).toHaveBeenCalledWith(guided, guided.options[0], '', false);
  });

  it('leaves out the guide\'s options and effects while an answer is in flight, keeping the why line', () => {
    render(<EscalationInbox escalations={[guided]} answers={answers({ sending: new Map([[guided.id, 'Allow']]) })} open onToggle={() => {}} onOpenTask={() => {}} />);
    expect(screen.getByText(GUIDE.why)).toBeTruthy();
    expect(screen.queryByText('What each choice does')).toBeNull();
  });
});
