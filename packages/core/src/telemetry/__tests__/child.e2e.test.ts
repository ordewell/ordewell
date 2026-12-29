import { afterEach, expect, it, vi } from 'vitest';
import { childTask, delegated, DONE, roots, SUBMIT, tree } from '../../services/__tests__/delegatedTaskKit';
import { removeDir } from '../../testing';
import { attrs, config, link, spans } from './receiver';

afterEach(async () => {
  while (roots.length) await removeDir(roots.pop()!);
});

it('links the child run to the task that opened it', async () => {
  const { parent } = tree([SUBMIT([childTask('a', 1)]), DONE], { config, tasks: [delegated()] });
  await parent.execute({ command: 'run_plan' }, { kind: 'user' });
  await vi.waitFor(() => expect(spans.filter(s => s.name === 'Run')).toHaveLength(2), { timeout: 20_000 });
  const above = spans.find(s => s.name === 'T0001' && attrs(s)['session.id'] === parent.sessionId)!;
  const child = spans.find(s => s.name === 'Run' && attrs(s)['session.id'] !== parent.sessionId)!;
  expect(child.links).toContainEqual(link(above));
});
