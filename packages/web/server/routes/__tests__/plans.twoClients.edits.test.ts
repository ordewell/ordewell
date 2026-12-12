import { describe, expect, it } from 'vitest';
import type { ErrorBody, PlanEditResponse, SessionMessage } from '@ordewell/core';
import { daemonHarness, task } from './daemonHarness';

/*
 * Two clients on one session (ADR-0084 M8): both read the plan, both edit it,
 * and the one whose view went stale is refused rather than winning silently.
 */
function twoClients() {
  const harness = daemonHarness();
  harness.load([task('a', 1), task('b', 2)]);
  const seen = (): string => harness.session.runSnapshot().revision!;
  const send = (method: string, path: string, revision: string, body?: unknown) =>
    harness.app.request(`/api/plans/s1/${path}?revision=${revision}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  const title = (id: string) => harness.session.planTasks.find((t) => t.id === id)?.title;
  return { ...harness, seen, send, title };
}

const patches = (messages: SessionMessage[]) => messages.flatMap((m) => (m.type === 'task_updated' ? [m] : []));

describe('a plan edit made on an outdated plan', () => {
  it('is refused, says so in plain words, and carries the newer plan', async () => {
    const { send, seen, title } = twoClients();
    const bothSee = seen();

    expect((await send('PUT', 'tasks/a', bothSee, { title: 'From the laptop' })).status).toBe(200);
    const late = await send('PUT', 'tasks/a', bothSee, { title: 'From the desktop' });

    expect(late.status).toBe(409);
    const body = await late.json() as ErrorBody;
    expect(body.code).toBe('plan_outdated');
    expect(body.error).toBe('Not saved: the plan changed since you opened it. Here is the newer plan.');
    expect(body.plan?.tasks[0].title).toBe('From the laptop');
    expect(body.plan?.revision).toBe(seen());
    expect(title('a')).toBe('From the laptop');
  });

  it('tells both clients the revision an edit left, so the one that follows is current', async () => {
    const { send, seen, messages, title } = twoClients();
    const first = await send('PUT', 'tasks/a', seen(), { title: 'One' });
    const answered = (await first.json() as PlanEditResponse).revision;

    expect(answered).toBe(seen());
    expect(patches(messages).at(-1)?.revision).toBe(answered);
    expect((await send('PUT', 'tasks/b', answered!, { title: 'Two' })).status).toBe(200);
    expect(title('b')).toBe('Two');
  });

  it.each([
    ['a card edit', 'POST', 'tasks/a/card-edit', { kind: 'prompt', prompt: 'late' }],
    ['a removal', 'DELETE', 'tasks/a', undefined],
    ['an added task', 'POST', 'tasks', { title: 'Late' }],
  ])('refuses %s too', async (_what, method, path, body) => {
    const { send, seen, session } = twoClients();
    const bothSee = seen();
    await send('PUT', 'tasks/b', bothSee, { title: 'Changed elsewhere' });

    const late = await send(method, path, bothSee, body);

    expect(late.status).toBe(409);
    expect((await late.json() as ErrorBody).code).toBe('plan_outdated');
    expect(session.planTasks.map((t) => [t.id, t.prompt])).toEqual([['a', 'do a'], ['b', 'do b']]);
  });
});
