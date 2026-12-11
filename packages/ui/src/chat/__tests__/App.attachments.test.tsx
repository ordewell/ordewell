import React from 'react';
import { describe, it, expect, beforeEach } from 'vitest';
import { render, fireEvent, screen, waitFor } from '@testing-library/react';
import App from '../../test/ChatApp';
import { api } from './webview';

/* Files pasted on the chat's composer go with the message they were sent with, a skill's included. */

// 3x2.png, as core's attachment fixtures hold it.
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVR42mNwaDgAQQxwFgBXFAkBu3uNvAAAAABJRU5ErkJggg==';
const png = (name = 'shot.png') => new File([Uint8Array.from(atob(PNG_BASE64), (c) => c.charCodeAt(0))], name, { type: 'image/png' });

const textarea = () => document.querySelector('.chat-input-row textarea') as HTMLTextAreaElement;

describe('a message sent with files from the chat', () => {
  beforeEach(() => {
    render(<App />);
    api.post.mockClear();
  });

  it('sends the files with a message that invokes a skill', async () => {
    fireEvent.paste(textarea(), { clipboardData: { files: [png()], types: ['Files'], getData: () => '' } });
    const chip = (await screen.findByText('shot.png')).closest('li')!;
    await waitFor(() => expect(chip.getAttribute('aria-busy')).toBe('false'));

    fireEvent.change(textarea(), { target: { value: '/myskill look at this' } });
    fireEvent.keyDown(textarea(), { key: 'Enter' });

    expect(api.post).toHaveBeenCalledWith(expect.objectContaining({
      type: 'sendMessage', text: '/myskill look at this', attachments: [{ name: 'shot.png', mime: 'image/png', data: PNG_BASE64 }],
    }));
  });
});
