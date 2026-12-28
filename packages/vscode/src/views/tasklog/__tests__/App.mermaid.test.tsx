import React from 'react';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { act, render, waitFor } from '@testing-library/react';
import type { HostToTaskLog } from '@ordewell/ui/protocol';
import App from '../App';

const FLOWCHART = [
  '```mermaid',
  'flowchart LR',
  '  A[TaskStart] --> B[TaskEnd]',
  '```',
].join('\n');

describe('TaskLog App: Mermaid diagrams', () => {
  const originalGetContext = HTMLCanvasElement.prototype.getContext;

  beforeAll(() => {
    HTMLCanvasElement.prototype.getContext = (() => null) as unknown as typeof originalGetContext;
  });

  afterAll(() => {
    HTMLCanvasElement.prototype.getContext = originalGetContext;
  });

  it('provides MermaidContext and renders Mermaid blocks in the task-log webview', async () => {
    render(<App />);

    const init: HostToTaskLog = {
      type: 'init',
      blocks: [
        {
          id: 'block-1',
          type: 'message',
          role: 'planner',
          text: FLOWCHART,
          timestamp: '',
        },
      ],
      status: {
        taskId: 'task-1',
        order: 1,
        title: 'Demo task',
        runner: 'codex',
        header: {
          state: { kind: 'running', label: 'Running' },
          working: true,
          live: true,
          continues: false,
          canSend: false,
          commands: [],
          usage: [],
        },
        taskStatus: 'in_progress',
        idleSince: null,
        turnStartedAt: null,
        lastTurnEnd: null,
        queued: [],
        attempts: [1],
        attempt: 1,
      },
    };

    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data: init }));
    });

    // The first diagram loads Mermaid itself, which takes a busy CI machine longer than the default second.
    const svg = await waitFor(() => {
      const el = document.querySelector('.mermaid-diagram .mermaid-stage svg');
      expect(el).not.toBeNull();
      return el!;
    }, { timeout: 4_000 });

    expect(svg.textContent).toContain('TaskStart');
    expect(svg.textContent).toContain('TaskEnd');
  });
});
