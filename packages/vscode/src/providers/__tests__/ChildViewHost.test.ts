import { describe, expect, it, vi } from 'vitest';
import type { ChildPlanHandle } from '@ordewell/core';
import { ChildViewHost } from '../ChildViewHost';
import type { HostToWebview } from '@ordewell/ui/protocol';

const NOT_OPEN = 'The child plan is no longer open.';
const APPROVE = { answerId: 'a1', childId: 'child', taskId: 'nested', question: 'Which?', answer: 'approve' } as const;

function selected(overrides: Partial<ChildPlanHandle>) {
  const entry = { sessionId: 'child', parent: 'root', node: '0/1', taskId: 'd', title: 'Delegate', depth: 1, state: 'parked' as const };
  const handle = { entry: () => entry, view: () => ({ child: entry, plan: null, run: { tasks: [], runMerge: null, handoff: null, mergeResult: null } }), watch: () => () => {}, ...overrides } as unknown as ChildPlanHandle;
  const directory = { list: async () => [entry], find: vi.fn(async (_id: string): Promise<ChildPlanHandle | null> => handle), onChange: () => () => {} };
  const post = vi.fn<(message: HostToWebview) => void>();
  return { host: new ChildViewHost(() => directory as never, post), post, directory };
}

describe('child view host', () => {
  it('closes a child when the root session changes', async () => {
    let root = 'root';
    const entry = { sessionId: 'child', parent: 'root', node: '0/1', title: 'Delegate', depth: 1, state: 'parked' as const };
    const handle = { view: () => ({ child: entry, plan: null, run: { tasks: [], runMerge: null, handoff: null, mergeResult: null } }), watch: () => () => {} } as unknown as ChildPlanHandle;
    const directory = { list: async () => [], find: async () => handle, onChange: () => () => {} };
    const post = vi.fn();
    const host = new ChildViewHost(() => directory as never, post, () => root);
    await host.refresh();
    await host.open('child');
    root = 'other';
    await host.refresh();
    expect(post).toHaveBeenCalledWith({ type: 'childClosed' });
    host.dispose();
  });
  it('refreshes the selected view when a child ends without another frame', async () => {
    let changed = () => {};
    const entry = { sessionId: 'child', parent: 'root', node: '0/1', taskId: 'd', title: 'Delegate', depth: 1, state: 'parked' as 'parked' | 'ended' };
    const handle = { entry: () => entry, view: () => ({ child: { ...entry }, plan: null, run: { tasks: [], runMerge: null, handoff: null, mergeResult: null } }), watch: () => () => {} } as unknown as ChildPlanHandle;
    const directory = { list: async () => [entry], find: async () => handle, onChange: (listener: () => void) => { changed = listener; return () => {}; } };
    const post = vi.fn();
    const host = new ChildViewHost(() => directory as never, post);
    host.start();
    await host.open('child');
    entry.state = 'ended';
    changed();
    await vi.waitFor(() => expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: 'childView', view: expect.objectContaining({ child: expect.objectContaining({ state: 'ended' }) }) })));
    host.dispose();
  });
  it('reads and messages only the child selected through the directory', async () => {
    const entry = { sessionId: 'child', parent: 'root', node: '0/1', taskId: 'd', title: 'Delegate', depth: 1, state: 'parked' as const };
    const message = vi.fn(() => ({ ok: true as const, status: 'queued' as const }));
    const handle = { entry: () => entry, view: () => ({ child: entry, plan: null, run: { tasks: [], runMerge: null, handoff: null, mergeResult: null } }), watch: () => () => {}, message } as unknown as ChildPlanHandle;
    const directory = { list: async () => [entry], find: async (id: string) => id === 'child' ? handle : null, onChange: () => () => {} };
    const post = vi.fn();
    const host = new ChildViewHost(() => directory as never, post);
    await host.open('child');
    expect(await host.message('child', 'Please check rounding.')).toBe('queued');
    expect(message).toHaveBeenCalledWith('Please check rounding.');
    await expect(host.message('other', 'wrong tree')).rejects.toThrow(NOT_OPEN);
    expect(message).toHaveBeenCalledTimes(1);
    host.dispose();
  });
  it('refuses a message when the selection moved before it reached its child', async () => {
    const message = vi.fn();
    const { host, directory } = selected({ message });
    await host.open('child');
    directory.find.mockImplementationOnce(async () => { host.close(); return null; });
    await expect(host.message('child', 'Carry on')).rejects.toThrow(NOT_OPEN);
    await expect(host.message('child', 'Carry on')).rejects.toThrow(NOT_OPEN);
    expect(message).not.toHaveBeenCalled();
    host.dispose();
  });
  it('reads a page of the tree, and refuses in its words', async () => {
    const { host, directory } = selected({});
    const page = { plans: [], from: 1, total: 0, states: { working: 0, parked: 0, ended: 0 } };
    const overview = vi.fn(async (): Promise<unknown> => page);
    Object.assign(directory, { overview });
    expect(await host.tree({ under: 'root/1', from: 1 })).toEqual(page);
    expect(overview).toHaveBeenCalledWith({ under: 'root/1', from: 1 });
    overview.mockResolvedValue({ refused: '"root/9" names no plan below this one.' });
    await expect(host.tree({ under: 'root/9', from: 1 })).rejects.toThrow('"root/9" names no plan below this one.');
    host.dispose();
  });
  it('stops a task of the plan that holds it, open or not, and refuses in the tree\'s words', async () => {
    const control = vi.fn(async () => ({ ok: true as const, message: 'Stopped #2 "Write the CSV".' }));
    const { host, directory } = selected({ control });
    expect(await host.plans()).toHaveLength(1);
    expect(await host.stop('child', 'nested')).toBe('Stopped #2 "Write the CSV".');
    expect(control).toHaveBeenCalledWith('nested', { kind: 'stop' });
    control.mockResolvedValue({ ok: false, code: 'view_only', message: 'Continue its task.' } as never);
    await expect(host.stop('child', 'nested')).rejects.toThrow('This child plan has ended, so it only reads.');
    directory.find.mockResolvedValue(null);
    await expect(host.stop('child', 'nested')).rejects.toThrow(NOT_OPEN);
    host.dispose();
  });
  it('closes a child that leaves the tree, rather than draw a plan nothing can reach', async () => {
    let changed = () => {};
    const { host, post, directory } = selected({});
    (directory as { onChange: (listener: () => void) => () => void }).onChange = (listener) => { changed = listener; return () => {}; };
    host.start();
    await host.open('child');
    post.mockClear();
    directory.find.mockResolvedValue(null);
    changed();
    await vi.waitFor(() => expect(post).toHaveBeenCalledWith({ type: 'childClosed' }));
    expect(post).toHaveBeenCalledWith({ type: 'childNotice', childId: 'child', message: 'The child plan is no longer open.' });
    expect(post).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'childView' }));
    host.dispose();
  });
  it('shows a returning webview the child it had open, its chat included', async () => {
    const entry = { sessionId: 'child', parent: 'root', node: '0/1', title: 'Delegate', depth: 1, state: 'parked' as const };
    const plan = { conversationHistory: [{ role: 'user', content: 'Check the rounding.', timestamp: '2026-11-02T10:00:00.000Z' }] };
    const { host, post } = selected({ view: () => ({ child: entry, plan, run: { tasks: [], runMerge: null, handoff: null, mergeResult: null } }) as never });
    await host.open('child');
    post.mockClear();
    host.resend();
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: 'childView' }));
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: 'childConversation', childId: 'child' }));
    host.close();
    post.mockClear();
    host.resend();
    expect(post).not.toHaveBeenCalled();
    host.dispose();
  });
  it('answers a question on the selected child, echoing it as it was read, and draws the child when asked', async () => {
    const control = vi.fn(async () => ({ ok: true as const, message: 'Rejected.' }));
    const { host, post, directory } = selected({ control });
    await host.open('child');
    await host.answer({ answerId: 'a1', childId: 'child', taskId: 'nested', question: 'Which rounding?', answer: 'reject', reason: 'Use floor.' });
    // Found again for the act: a handle speaks for the tree it was found in.
    expect(directory.find).toHaveBeenCalledTimes(2);
    expect(control).toHaveBeenCalledWith('nested', { kind: 'checkpoint', answer: 'reject', question: 'Which rounding?', reason: 'Use floor.' });

    post.mockClear();
    await host.show('other');
    expect(post).not.toHaveBeenCalled();
    await host.show('child');
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: 'childView' }));
    host.dispose();
  });
  it('throws what refused an act, and never offers a Continue that a fresh retry may have taken away', async () => {
    const ended = { ok: false as const, code: 'view_only' as const, message: 'This child plan has ended, so it only reads. Continue its task to speak to it.' };
    const moved = { ok: false as const, code: 'not_waiting' as const, message: 'That checkpoint is not waiting any more.' };
    const { host } = selected({ message: () => ended, control: vi.fn().mockResolvedValueOnce(ended).mockResolvedValueOnce(moved) });
    await host.open('child');
    await expect(host.message('child', 'Hello')).rejects.toThrow(/^This child plan has ended, so it only reads\.$/);
    await expect(host.answer(APPROVE)).rejects.toThrow(/^This child plan has ended, so it only reads\.$/);
    await expect(host.answer(APPROVE)).rejects.toThrow('That checkpoint is not waiting any more.');
    host.dispose();
  });
  it('refuses an answer to a child that left the tree or is not the one on screen', async () => {
    const control = vi.fn(async () => ({ ok: true as const, message: 'Approved.' }));
    const { host, directory } = selected({ control });
    await expect(host.answer(APPROVE)).rejects.toThrow(NOT_OPEN);
    await host.open('child');
    directory.find.mockResolvedValueOnce(null);
    await expect(host.answer(APPROVE)).rejects.toThrow(NOT_OPEN);
    expect(control).not.toHaveBeenCalled();
    host.dispose();
  });
});
