import React from 'react';
import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import type { DisplayBlock, MessageRole } from '@ordewell/core';
import { OvertakenContext, overtakenByMerge } from '../overtaken';
import ChatMessage from '../components/ChatMessage';

const say = (id: string, role: MessageRole, text: string): DisplayBlock => ({ type: 'message', id, role, text, streaming: false });
const WAITS = 'The work waits for you to merge it into main.';

/** The supervisor's last word at a run's end is that a merge waits: once it is merged, opened again a day later, that must not read as so still. */
describe('the supervisor\'s last message once the run is merged', () => {
  it.each([
    'You merged the run\'s work into your branch.',
    'You merged the run\'s work into your branch. (from iPhone)',
    'Merged the run\'s work into your branch: by supervisor.',
    'Ordewell setting: auto-merged at the end of the run',
    'Merged ordewell/07b34772/integration into your checked-out branch.',
    'Merged ordewell/07b34772/integration into the checked-out branch of every repository. Look closer at #2.',
  ])('was said before it: %s', (line) => {
    expect(overtakenByMerge([say('a', 'supervisor', 'Task #1 passed.'), say('b', 'supervisor', WAITS), say('c', 'system', line)], undefined)).toBe('b');
  });

  it('was said before a merge the conversation does not tell of, made with git or by a sweep', () => {
    expect(overtakenByMerge([say('b', 'supervisor', WAITS)], 'r1')).toBe('b');
  });

  it('stands while nothing is merged, and where it came after the merge', () => {
    expect(overtakenByMerge([say('b', 'supervisor', WAITS)], undefined)).toBeUndefined();
    expect(overtakenByMerge([say('c', 'system', 'You merged the run\'s work into your branch.'), say('d', 'supervisor', 'It is merged.')], 'r1')).toBeUndefined();
  });

  it('is not taken from words that are not Ordewell\'s own', () => {
    expect(overtakenByMerge([say('b', 'supervisor', WAITS), say('c', 'user', 'You merged the run\'s work into your branch.')], undefined)).toBeUndefined();
  });

  it('says so over the message, and over no other', () => {
    const { container } = render(<OvertakenContext.Provider value="b">
      <ChatMessage block={say('a', 'supervisor', 'Task #1 passed.') as never} />
      <ChatMessage block={say('b', 'supervisor', WAITS) as never} />
    </OvertakenContext.Provider>);
    expect([...container.querySelectorAll('.chat-msg-label')].map((label) => label.textContent)).toEqual(['Supervisor', 'Supervisor · before the merge']);
  });
});
