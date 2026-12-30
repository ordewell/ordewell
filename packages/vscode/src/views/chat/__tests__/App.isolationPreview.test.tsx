import React from 'react';
import { describe, it, expect, beforeEach } from 'vitest';
import { render } from '@testing-library/react';
import type { IsolationPreview } from '@ordewell/core';
import App from '../App';
import { hostBridge, post } from './hostBridge';

const notice = () => document.querySelector('[data-note="uncommitted"]');
const preview = (branch: string): IsolationPreview => ({
  status: 'dirty', shared: [], repos: [{ path: '.', head: { kind: 'branch', branch, commit: 'a1b2c3d' }, dirty: true }],
});

/** The startup view as the host drives it, on a window that can plan. */
describe('the startup view\'s uncommitted changes', () => {
  beforeEach(() => {
    render(<App />);
    hostBridge();
    post({ type: 'setConfiguredProviders', providers: ['openrouter'] });
  });

  it('is absent until the host says, with the composer and the first screen already usable', () => {
    expect(document.body.textContent).toContain('What would you like to build?');
    expect(notice()).toBeNull();
    expect(document.querySelector('textarea')).not.toBeNull();
  });

  it('shows uncommitted changes the host found, and the current branch replaces an old one', () => {
    post({ type: 'isolationPreview', preview: preview('main') });
    expect(notice()?.textContent).toBe('Uncommitted changes on main.');

    post({ type: 'isolationPreview', preview: preview('feature/x') });
    expect(notice()?.textContent).toBe('Uncommitted changes on feature/x.');
  });

  it('withdraws the line while the host re-reads', () => {
    post({ type: 'isolationPreview', preview: preview('main') });

    post({ type: 'isolationPreview', preview: null });

    expect(notice()).toBeNull();
    expect(document.body.textContent).not.toContain('main');
  });

  it('says nothing of a folder with nothing uncommitted', () => {
    post({ type: 'isolationPreview', preview: { ...preview('main'), status: 'ready' } });
    expect(notice()).toBeNull();
    post({ type: 'isolationPreview', preview: { status: 'no-repo', repos: [], shared: [] } });
    expect(notice()).toBeNull();
  });

  it('survives a new session: the repositories belong to the workspace', () => {
    post({ type: 'isolationPreview', preview: preview('main') });

    post({ type: 'restoreChat' });
    post({ type: 'setState', state: 'empty' });

    expect(notice()?.textContent).toBe('Uncommitted changes on main.');
  });
});

describe('the first screen when nothing can plan', () => {
  it('leaves the repositories to the screen after it, since nothing can run from here', () => {
    render(<App />);
    hostBridge();
    post({ type: 'setConfiguredProviders', providers: [] });
    post({ type: 'setRunners', runners: [] });
    post({ type: 'setPlannerBackends', backends: [], provider: 'openrouter' });
    post({ type: 'isolationPreview', preview: preview('main') });

    expect(document.querySelector('.get-started')).not.toBeNull();
    expect(notice()).toBeNull();

    post({ type: 'setConfiguredProviders', providers: ['openrouter'] });
    expect(notice()?.textContent).toBe('Uncommitted changes on main.');
  });
});
