import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createTask, INTERRUPTED_REASON, RUN_SETTINGS_DEFAULTS, type ChildPlanEntry, type Escalation, type RunView, type Task } from '@ordewell/core';
import type { PhoneBridge, PhoneCallAnswer, PhoneSessionStart } from '../bridge';
import { PhoneApp } from '../PhoneApp';
import { PhoneNavigation } from '../navigation';
import { PhoneSessionHost } from '../phoneSessionHost';
import { PhoneTransport } from '../phoneTransport';

/*
 * A session opened after a restart: one task it cut, and one delegated task it
 * cut whose subplanner's tree row says only `failed`, as an older computer's
 * would too.
 */

const verdict = { outcome: 'fail' as const, reason: INTERRUPTED_REASON, checks: [], decidedAt: '2026-10-01T00:00:00Z' };
const task = (id: string, order: number, title: string, over: Partial<Task> = {}): Task => ({ ...createTask({ id, order, title, prompt: title }), subtasks: [], status: 'failed', verdict, attempted: true, ...over }) as Task;
const ROOT = [task('t1', 1, 'Parse the config'), task('d1', 2, 'Rework the import', { type: 'delegated', goal: 'Rework the import' })];
const CHILD: ChildPlanEntry = { sessionId: 's-one', parent: 's1', taskId: 'd1', depth: 1, title: 'Rework the import', node: 'root/s-one', state: 'ended' };
const WAIT: Escalation = { id: 'failed:t1:1', kind: 'failed', task: { id: 't1', ref: '#1', title: 'Parse the config' }, reason: INTERRUPTED_REASON, options: [{ id: 'retry', label: 'Retry' }, { id: 'skip', label: 'Skip' }] };

function computer() {
  const ok = (data: unknown): PhoneCallAnswer => ({ status: 200, body: JSON.stringify(data) });
  const plan = (tasks: Task[]) => ({ tasks, generatedAt: '', lastUpdated: '', status: 'approved', runners: ['claude-code'], conversationHistory: [] });
  const run = (tasks: object[]): RunView => ({ tasks, runMerge: null, handoff: null, mergeResult: null, escalations: tasks === ROOT ? [WAIT] : [] }) as unknown as RunView;
  const frame = (stream: number, body: object) => transport.events.frame(stream, JSON.stringify(body));
  const bridge = {
    ready: vi.fn(),
    call: vi.fn<PhoneBridge['call']>(async (route) => {
      if (route === 'sessions.load') return ok({ ok: true, goal: 'Ship it', plan: plan(ROOT), run: run(ROOT) });
      if (route === 'settings.get') return ok({ delegationOffered: true, run: RUN_SETTINGS_DEFAULTS });
      if (route === 'children.list') return ok({ children: [CHILD] });
      if (route === 'children.get') return ok({ child: CHILD, goal: 'Rework the import', plan: plan([]), run: run([]), row: { ...CHILD, status: 'failed' }, position: { stream: 'c', seq: 0 } });
      if (route === 'children.tree') return ok({ plans: [], from: 1, total: 0, states: { working: 0, parked: 0, ended: 0 } });
      if (route === 'children.taskLog' || route === 'sessions.taskLog') return ok({ attempts: [], position: { stream: 'c', seq: 0 } });
      return ok({ ok: true });
    }),
    follow: vi.fn<PhoneBridge['follow']>(async (stream, of) => {
      frame(stream, { type: 'connected', sessionId: of ?? 's1' });
      if (of !== undefined) return;
      frame(stream, { type: 'run_snapshot', sessionId: 's1', view: run(ROOT), stream: 'd1', seq: 0 });
      frame(stream, { type: 'child_tree', sessionId: 's1', children: [CHILD] });
    }),
    unfollow: vi.fn<PhoneBridge['unfollow']>(async () => undefined),
    ask: vi.fn<PhoneBridge['ask']>(async () => null),
    openLink: vi.fn<PhoneBridge['openLink']>(async () => undefined),
    screen: vi.fn<PhoneBridge['screen']>(async () => undefined),
    lookAtFile: vi.fn(async () => null), showFile: vi.fn(async () => undefined),
  } satisfies PhoneBridge;
  const start: PhoneSessionStart = { sessionId: 's1', workspace: '/w', connected: true, scale: 1 };
  const transport: PhoneTransport = new PhoneTransport(bridge, start);
  return { start, transport, host: new PhoneSessionHost(start, transport, bridge), navigation: new PhoneNavigation(bridge) };
}

let open: ReturnType<typeof computer>;
const settle = () => act(async () => { await new Promise((resolve) => { setTimeout(resolve, 5); }); });
const shown = <T extends HTMLElement>(all: T[]): T => all.find((one) => !one.closest('[hidden]'))!;
const tap = async (element: HTMLElement) => { await act(async () => { fireEvent.click(element); }); await settle(); };
const tab = (name: RegExp) => shown(screen.getAllByRole('tab', { name }));
const row = (name: RegExp) => shown(screen.getAllByRole('button', { name }).filter((one) => one.classList.contains('task-heading')));
/** Every word and name on screen now. */
const said = (): string => [...document.querySelectorAll('body *')].filter((el) => !el.closest('[hidden]')).flatMap((el) => [el.getAttribute('aria-label'), el.getAttribute('title'), el.children.length === 0 ? el.textContent : null]).join(' | ');

describe('a phone on a session a restart cut (ADR-0081)', () => {
  beforeEach(async () => {
    window.HTMLElement.prototype.scrollIntoView = vi.fn();
    open = computer();
    render(<PhoneApp host={open.host} transport={open.transport} navigation={open.navigation} kept={open.start.place} />);
    await act(async () => { await open.host.show(); });
    await settle();
  });
  afterEach(() => { cleanup(); open.host.release(); });

  it('says Interrupted on the plan\'s rows and on the task\'s screen, never Failed', async () => {
    await tap(tab(/^Plan/));
    expect(said()).toContain('Interrupted');
    expect(said()).not.toMatch(/failed/i);
    await tap(row(/Parse the config/));
    expect(said()).toContain('Interrupted');
    expect(said()).not.toMatch(/failed/i);
  });

  it('says so on what needs the person', async () => {
    await tap(tab(/^Needs/));
    expect(said()).not.toMatch(/failed/i);
  });

  it('says so at the head of the subplanner it cut', async () => {
    await tap(tab(/^Plan/));
    await tap(row(/Rework the import/));
    expect(document.querySelector('[data-status="failed"]')).toBeNull();
    expect(said()).not.toMatch(/failed/i);
  });
});
