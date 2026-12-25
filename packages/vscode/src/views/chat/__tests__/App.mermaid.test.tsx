import React from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import App from '../App';
import { hostBridge } from './hostBridge';

const FLOWCHART = [
  'Here is the flow:',
  '',
  '```mermaid',
  'flowchart LR',
  '  A[Start] --> B[End]',
  '```',
].join('\n');

describe('App: Mermaid diagrams', () => {
  const originalGetContext = HTMLCanvasElement.prototype.getContext;

  beforeAll(() => {
    // jsdom logs an error when Mermaid probes canvas 2D text measurement before falling back to metric tables.
    HTMLCanvasElement.prototype.getContext = (() => null) as unknown as typeof originalGetContext;
  });

  afterAll(() => {
    HTMLCanvasElement.prototype.getContext = originalGetContext;
  });

  afterEach(() => {
    document.body.className = '';
  });

  it('provides MermaidContext and renders Mermaid blocks with zoom controls in the chat webview', async () => {
    render(<App />);
    const host = hostBridge();

    host.session({
      type: 'planner_message',
      content: FLOWCHART,
      timestamp: '',
      turnId: 'turn-1',
    });

    const stage = await waitFor(() => {
      const el = document.querySelector('.mermaid-diagram .mermaid-stage svg');
      expect(el).not.toBeNull();
      return el!;
    });

    expect(stage.textContent).toContain('Start');
    expect(stage.textContent).toContain('End');
    expect(screen.getByRole('status', { name: 'Zoom' })).toHaveTextContent('100%');

    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    expect(screen.getByRole('status', { name: 'Zoom' })).toHaveTextContent('125%');

    fireEvent.click(screen.getByRole('button', { name: 'Reset zoom' }));
    expect(screen.getByRole('status', { name: 'Zoom' })).toHaveTextContent('100%');
  });

  it('re-renders diagrams when VS Code switches body theme classes between light, dark, and high-contrast', async () => {
    document.body.className = 'vscode-light';
    render(<App />);
    const host = hostBridge();

    host.session({
      type: 'planner_message',
      content: FLOWCHART,
      timestamp: '',
      turnId: 'turn-theme',
    });

    const lightSvg = await waitFor(() => {
      const el = document.querySelector('.mermaid-diagram .mermaid-stage svg');
      expect(el).not.toBeNull();
      return el!.outerHTML;
    });

    document.body.className = 'vscode-dark';
    const darkSvg = await waitFor(() => {
      const el = document.querySelector('.mermaid-diagram .mermaid-stage svg');
      expect(el).not.toBeNull();
      expect(el!.outerHTML).not.toBe(lightSvg);
      return el!.outerHTML;
    });

    document.body.className = 'vscode-high-contrast';
    await waitFor(() => {
      const el = document.querySelector('.mermaid-diagram .mermaid-stage svg');
      expect(el).not.toBeNull();
      expect(el!.outerHTML).toBe(darkSvg);
    });
  });
});
