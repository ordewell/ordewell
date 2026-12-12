import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import type { MessageBlock } from '@ordewell/core/plan-utils';
import ChatMessage from '../ChatMessage';
import { RemoveAttachmentsContext } from '../../removeAttachments';

const sent: MessageBlock = {
  type: 'message', id: 'b1', role: 'user', text: 'this breaks', streaming: false,
  attachments: [{ name: 'shot.png', kind: 'image' }, { name: 'spec.pdf', kind: 'pdf' }],
};

describe('a message sent with attachments, in the chat history', () => {
  it('names each file it was sent with', () => {
    render(<ChatMessage block={sent} />);

    const files = within(screen.getByRole('list', { name: 'Sent with' })).getAllByRole('listitem');
    expect(files.map((f) => f.textContent)).toEqual(['shot.png', 'spec.pdf']);
  });

  it('offers Remove attachments where the host can remove them', () => {
    const remove = vi.fn();
    render(<RemoveAttachmentsContext.Provider value={remove}><ChatMessage block={sent} /></RemoveAttachmentsContext.Provider>);

    fireEvent.click(screen.getByRole('button', { name: 'Remove attachments' }));

    expect(remove).toHaveBeenCalledOnce();
  });

  it('offers no removal where the host has none, and names nothing for a message sent with none', () => {
    render(<ChatMessage block={{ ...sent, attachments: undefined }} />);

    expect(screen.queryByRole('list', { name: 'Sent with' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove attachments' })).toBeNull();
  });
});
