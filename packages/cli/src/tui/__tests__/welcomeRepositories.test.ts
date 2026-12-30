import { describe, it, expect, beforeAll } from 'vitest';
import type { IsolationPreview, PreviewRepo } from '@ordewell/core';
import { initialState, reduce, type Action } from '../reducer';
import { render } from '../render';
import { chatScrollMax } from '../layout';
import { stripAnsi, style, width } from '../ansi';
import type { TuiState } from '../state';

beforeAll(() => { style.enabled = false; });

const on = (path: string, branch: string, extra: Partial<PreviewRepo> = {}): PreviewRepo => ({
  path,
  head: { kind: 'branch', branch, commit: 'a1b2c3d' },
  dirty: false,
  ...extra,
});

const preview = (status: IsolationPreview['status'], repos: PreviewRepo[] = [], extra: Partial<IsolationPreview> = {}): IsolationPreview =>
  ({ status, repos, shared: [], ...extra });

const welcome = (over: Partial<TuiState> = {}): TuiState => initialState({ rows: 40, cols: 100, ...over });
const text = (state: TuiState): string => render(state).map(stripAnsi).join('\n');
const flat = (state: TuiState): string => text(state).replace(/\s+/g, ' ');

describe('the welcome repositories', () => {
  it('are not named while nothing in them is uncommitted, nor before they are read', () => {
    const plain = text(welcome({ isolationPreview: preview('no-repo') }));
    for (const isolationPreview of [undefined, null, preview('ready', [on('.', 'main')]), preview('failed', [], { error: 'git did not answer' }), preview('no-commits', [on('api', 'main')])]) {
      expect(text(welcome({ isolationPreview }))).toBe(plain);
    }
    expect(plain).not.toMatch(/repositor|worktree|branch/i);
  });

  it('name the uncommitted changes and the start-time decision a dirty tree waits on', () => {
    const out = flat(welcome({
      isolationPreview: preview('dirty', [on('api', 'main', { dirty: true }), on('web', 'main')], { shared: ['web'] }),
    }));

    expect(out).toContain('api · on main (a1b2c3d) · uncommitted changes to tracked files');
    expect(out).toContain('web · on main (a1b2c3d)');
    expect(out).toContain('A run asks how to start; with the supervisor at Act it starts from your last commit');
    expect(out).toContain('Shared live between tasks: web');
  });

  it('keep a long repository name and branch whole in a narrow pane, inside its width', () => {
    const cols = 32;
    const state = welcome({
      rows: 40,
      cols,
      isolationPreview: preview('dirty', [on('services/an-extraordinarily-long-repository-name', 'feature/a-very-long-branch-name', { dirty: true })]),
    });

    for (const line of render(state)) expect(width(line)).toBeLessThanOrEqual(cols);
    expect(text(state).replace(/\s+/g, '')).toContain('services/an-extraordinarily-long-repository-name');
    expect(flat(state)).toContain('You have uncommitted changes.');
  });

  it('stay inside a short terminal when there are many, and scroll back to what they are about', () => {
    const repos = Array.from({ length: 12 }, (_, i) => on(`services/svc-${i}`, 'main', { dirty: true }));
    const state = welcome({ rows: 8, cols: 32, isolationPreview: preview('dirty', repos) });

    expect(render(state)).toHaveLength(8);
    for (const line of render(state)) expect(width(line)).toBeLessThanOrEqual(32);
    const max = chatScrollMax(state);
    expect(max).toBeGreaterThan(0);
    const reachable = Array.from({ length: max + 1 }, (_, scroll) => flat({ ...state, scroll })).some((frame) => frame.includes('You have uncommitted changes.'));
    expect(reachable).toBe(true);
  });
});

describe('the welcome preview discards a stale read', () => {
  const apply = (actions: Action[], start: TuiState = welcome()): TuiState =>
    actions.reduce((state, action) => reduce(state, action).state, start);

  it('keeps the newer read when an older answer lands after it', () => {
    const state = apply([
      { type: 'isolationPreviewLoading', read: 1 },
      { type: 'isolationPreviewLoading', read: 2 },
      { type: 'isolationPreviewLoaded', read: 1, preview: preview('no-repo') },
      { type: 'isolationPreviewLoaded', read: 2, preview: preview('ready', [on('.', 'main')]) },
    ]);

    expect(state.isolationPreview?.status).toBe('ready');
  });

  it('ignores an older failure once a newer answer is on screen', () => {
    const state = apply([
      { type: 'isolationPreviewLoading', read: 1 },
      { type: 'isolationPreviewLoaded', read: 1, preview: preview('ready', [on('.', 'main')]) },
      { type: 'isolationPreviewFailed', read: 0, message: 'old failure' },
      { type: 'isolationPreviewLoading', read: 2 },
      { type: 'isolationPreviewFailed', read: 1, message: 'stale failure' },
    ]);

    expect(state.isolationPreview).toBeNull();
  });

  it('shows a transport failure as a failed read, never as no repository', () => {
    const state = apply([
      { type: 'isolationPreviewLoading', read: 1 },
      { type: 'isolationPreviewFailed', read: 1, message: 'the server had stopped' },
    ]);

    expect(state.isolationPreview).toMatchObject({ status: 'failed', repos: [], shared: [], error: 'the server had stopped' });
    expect(text(state)).not.toContain('No Git repository');
  });

  it('asks again when a revived daemon answers, so a replaced workspace config is not kept', () => {
    const next = reduce(welcome({ isolationPreview: preview('ready', [on('.', 'main')]) }), { type: 'daemonReconnected' });

    expect(next.effects).toEqual([{ type: 'loadIsolationPreview' }]);
  });
});

describe('the welcome preview when the terminal comes back to the front', () => {
  it('is read again with the last answer left on screen, and only on the start screen', () => {
    const state = welcome({ isolationPreview: preview('dirty', [on('.', 'main', { dirty: true })]) });

    const back = reduce(state, { type: 'windowFocused' });
    expect(back.effects).toEqual([{ type: 'loadIsolationPreview', quiet: true }]);
    expect(back.state).toBe(state);

    expect(reduce(welcome({ sessionId: 's1' }), { type: 'windowFocused' }).effects).toEqual([]);
  });
});
