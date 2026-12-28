import { afterEach, expect, it, vi } from 'vitest';
import { childTask, delegated, DONE, roots, statusOf, SUBMIT, tree, writingRunner } from '../../services/__tests__/delegatedTaskKit';
import { closeSessions } from '../../services/__tests__/sessionTestKit';
import { removeDir } from '../../testing';
import { configure, shutdown } from '..';
import { receiver } from './receiver';

const kit = receiver();
afterEach(async () => {
  await closeSessions();
  while (roots.length) await removeDir(roots.pop()!);
});

it('links a child plan to the attempt that opened it, and counts its tokens in its own trace only', async () => {
  configure(kit.settings(['traces']), {});
  const { parent } = tree([SUBMIT([childTask('a', 1)]), DONE], { runner: writingRunner({ a: ['a.txt'] }, { usage: 100 }), tasks: [delegated()] });
  await parent.execute({ command: 'run_plan' }, { kind: 'user' });
  await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe('completed'), { timeout: 20_000 });
  await shutdown();
  const spans = kit.rows('traces');
  const above = spans.find(s => s.name === 'attempt' && s.attrs['session.id'] === 'session-root')!;
  const child = String(above.attrs['ordewell.child_session.id']);
  const own = spans.filter(s => s.attrs['session.id'] === child);
  const roots = own.filter(s => !s.parent);
  expect(roots.map(s => s.name)).toEqual(expect.arrayContaining(['planner_turn', 'run']));
  for (const root of roots) expect([root.linked.parent_plan, root.attrs['ordewell.parent_session.id'], root.attrs['ordewell.parent_task.id']]).toEqual([above.span, 'session-root', 'd']);
  expect(spans.reduce((sum, s) => sum + Number(s.attrs['gen_ai.usage.input_tokens'] ?? 0), 0)).toBe(100);
});
