import { describe, expect, it } from 'vitest';
import { machineHeaders, type ConnectedMachine, type MachineIdentity } from '@ordewell/core';
import { daemonHarness, task } from './daemonHarness';

/*
 * The machine a request comes from (ADR-0084 M9) reaches the run's record
 * through the daemon's own routes.
 */
const STUDIO: MachineIdentity = { id: 'studio-id', name: 'studio' };
const LAPTOP: MachineIdentity = { id: 'laptop-id', name: 'laptop' };

function labelled() {
  let connected: ConnectedMachine[] = [];
  const harness = daemonHarness({ machine: STUDIO, connectedTo: () => connected });
  harness.load([task('a', 1), task('b', 2)]);
  const send = (as: MachineIdentity | undefined, method: string, path: string, body?: unknown) =>
    harness.app.request(`/api/plans/s1/${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(as ? machineHeaders(as) : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  const kept = () => (harness.session.planState?.conversationHistory ?? []).map((m) => [m.content, m.from ?? m.execution?.from]);
  return { ...harness, send, kept, connect: () => { connected = [{ ...LAPTOP, since: '2026-12-07T10:00:00.000Z' }]; } };
}

describe('a command a client sends', () => {
  it('is recorded with the machine it came from', async () => {
    const { send, kept } = labelled();

    expect((await send(LAPTOP, 'POST', 'execute-command', { command: 'skip_task', task: 'a' })).status).toBe(200);
    expect((await send(STUDIO, 'POST', 'execute-command', { command: 'skip_task', task: 'b' })).status).toBe(200);

    expect(kept()).toEqual([
      ['You skipped task #1 "Task a". (from laptop)', { machine: 'laptop', elsewhere: true }],
      ['You skipped task #2 "Task b".', { machine: 'studio' }],
    ]);
  });
});

describe('a plan edit a client sends', () => {
  it('is kept when it comes from another machine', async () => {
    const { send, kept } = labelled();

    await send(LAPTOP, 'PUT', 'tasks/a', { title: 'Renamed' });
    await send(LAPTOP, 'POST', 'tasks/a/card-edit', { kind: 'prompt', prompt: 'new' });
    await send(LAPTOP, 'POST', 'tasks', { title: 'Docs' });
    await send(LAPTOP, 'DELETE', 'tasks/b');

    expect(kept().map(([content]) => content)).toEqual([
      'Task #1 "Renamed" edited from laptop.',
      'Task #1 "Renamed" edited from laptop.',
      'Task "Docs" added from laptop.',
      'Task #2 "Task b" removed from laptop.',
    ]);
  });

  it('is left unrecorded on the machine doing the work until another is connected', async () => {
    const { send, kept, connect } = labelled();

    await send(STUDIO, 'PUT', 'tasks/a', { title: 'Alone' });
    await send(undefined, 'PUT', 'tasks/a', { title: 'Unnamed' });
    expect(kept()).toEqual([]);
    connect();
    await send(STUDIO, 'PUT', 'tasks/a', { title: 'Shared' });

    expect(kept()).toEqual([['Task #1 "Shared" edited from studio.', { machine: 'studio' }]]);
  });
});
