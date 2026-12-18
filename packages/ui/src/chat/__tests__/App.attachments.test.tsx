import React from 'react';
import { describe, it, expect, beforeEach } from 'vitest';
import { render, fireEvent, screen, waitFor } from '@testing-library/react';
import App from '../../test/ChatApp';
import { MAY_NOT_BE_READABLE } from '../components/ChatInput';
import type { ModelOption } from '../../shared/protocol';
import { api, post } from './webview';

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

describe('the note that the planner model may not read a file', () => {
  const MODELS: ModelOption[] = [
    { id: 'anthropic:claude-sonnet-4-5', label: 'Sonnet', provider: 'Anthropic', apiProvider: 'anthropic', readsImages: true },
    { id: 'deepseek:deepseek-chat', label: 'DeepSeek', provider: 'DeepSeek', apiProvider: 'deepseek', readsImages: false },
    { id: 'openai_compatible:local', label: 'Local', provider: 'Local', apiProvider: 'openai_compatible' },
  ];

  async function noteWith(orchestrator: string): Promise<boolean> {
    render(<App />);
    post({ type: 'setModelOptions', modelOptions: MODELS });
    // The vendor that serves the model plans: a planner reads only its own models' inputs.
    post({ type: 'setPlannerBackends', backends: [], provider: MODELS.find((m) => m.id === orchestrator)!.apiProvider! });
    post({ type: 'setModelConfig', modelConfig: { orchestrator } });
    fireEvent.paste(textarea(), { clipboardData: { files: [png()], types: ['Files'], getData: () => '' } });
    await screen.findByText('shot.png');
    return screen.queryByText(MAY_NOT_BE_READABLE) !== null;
  }

  it('hides for a model that reports it reads images', async () => {
    expect(await noteWith('anthropic:claude-sonnet-4-5')).toBe(false);
  });

  it('shows for a model that reports it reads text alone', async () => {
    expect(await noteWith('deepseek:deepseek-chat')).toBe(true);
  });

  it('shows for a model whose inputs are unknown', async () => {
    expect(await noteWith('openai_compatible:local')).toBe(true);
  });
});
