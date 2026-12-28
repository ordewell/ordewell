import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { closeSessions, makeSession } from '../../services/__tests__/sessionTestKit';
import { hitLimit, LIMIT, NOW, plan, prose, RESUME_AT, settled, supervised, task, until } from '../../services/__tests__/supervisorTestKit';
import { configure, shutdown } from '..';
import { TELEMETRY_CONTENT } from '../contract';
import { receiver } from './receiver';

// Real sessions, driven as a planner and a runner drive them: what the taps in
// the app's own files tell is under test here, not the shape of an event.

const kit = receiver();

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});
afterEach(async () => {
  await closeSessions();
  vi.useRealTimers();
});

const sent = async () => {
  vi.useRealTimers();
  await shutdown();
  const spans = kit.rows('traces');
  const named = (name: string) => spans.filter(s => s.name === name);
  const parent = (span: { parent: string }) => spans.find(s => s.span === span.parent)?.name;
  return { spans, named, parent };
};
const waitOver = () => vi.advanceTimersByTimeAsync(Date.parse(RESUME_AT) - Date.now());

it('traces a planner turn with its tools, its usage, and the wait and resend of a limit', async () => {
  configure(kit.settings(['traces'], TELEMETRY_CONTENT), {});
  const env = await supervised([task('t1', 1)], { execute: false, settings: { supervisorLevel: 'off' }, config: { aiProvider: 'claude-code' } });
  const turn = env.session.continueConversation('rename task 1');
  await until(() => env.planner.calls.length === 1);
  const tell = env.planner.calls[0].progress!;
  tell({ type: 'tool_call', tool: 'read_file', toolArgs: '{}', toolCallId: 'c' });
  tell({ type: 'tool_result', step: { id: 'i', tool: 'read_file', args: '{}', result: 'file text', success: true, outcome: 'success', toolCallId: 'c', timestamp: '' } });
  tell({ type: 'usage', record: { source: 'claude-code', model: 'm', inputTokens: 10, outputTokens: 2 } });
  env.planner.calls[0].finish({ kind: 'message', text: LIMIT, researchLog: [], failed: true });
  await turn;
  await waitOver();
  await until(() => env.planner.calls.length === 2);
  env.planner.calls[1].finish(prose('Renamed it.'));
  await settled();

  const { named, parent } = await sent();
  const [first, second] = named('planner_turn');
  expect(named('planner_turn')).toHaveLength(2);
  expect(first.attrs).toMatchObject({ 'session.id': env.session.sessionId, 'gen_ai.usage.input_tokens': 10, 'gen_ai.usage.output_tokens': 2 });
  expect(JSON.stringify(first.attrs)).toContain('rename task 1');
  expect(JSON.stringify(second.attrs)).toContain('Renamed it.');
  const [tool] = named('execute_tool');
  expect([tool.parent, JSON.stringify(tool.attrs).includes('file text')]).toEqual([first.span, true]);
  const [wait] = named('waiting');
  expect(parent(wait)).toBe('planner_turn');
  expect(second.links).toEqual([[first.trace, first.span], [wait.trace, wait.span]]);
});

it('traces a run: its task, each attempt with its turns and tools, and the wait between them', async () => {
  configure(kit.settings(['traces'], TELEMETRY_CONTENT), {});
  const env = await supervised([task('t1', 1)], { settings: { supervisorLevel: 'off' } });
  const first = env.run.of('t1');
  first.emitEvent({ type: 'turn_start', text: 'do t1' });
  first.emitEvent({ type: 'tool_call', id: 'c', name: 'Bash', args: { command: 'ls' } });
  first.emitEvent({ type: 'tool_result', id: 'c', name: 'Bash', output: 'a file', success: true });
  hitLimit(first);
  await until(() => env.session.planTasks[0].resumeAt === RESUME_AT);
  await waitOver();
  await until(() => env.run.spawnedIds().length === 2);
  const second = env.run.of('t1');
  second.emitEvent({ type: 'turn_start', text: 'go on' });
  second.reportComplete({ status: 'done', summary: 'did it' });
  second.emitTurnEnd('completed');
  second.emitExit(0);
  await until(() => env.session.planTasks[0].status === 'completed');
  await settled();

  const { named, parent } = await sent();
  expect(['run', 'task', 'attempt', 'runner_turn', 'execute_tool', 'usage_limit', 'waiting', 'resume'].map(name => named(name).length))
    .toEqual([1, 1, 2, 2, 1, 1, 1, 1]);
  expect(['task', 'attempt', 'runner_turn', 'execute_tool', 'waiting', 'resume'].map(name => parent(named(name)[0])))
    .toEqual(['run', 'task', 'attempt', 'runner_turn', 'task', 'attempt']);
  expect(named('attempt').map(s => [s.attrs['ordewell.attempt'], s.attrs['gen_ai.provider.name'], s.failed]))
    .toEqual([[1, 'claude-code', true], [2, 'claude-code', false]]);
  expect(named('attempt')[1].links).toEqual([[named('waiting')[0].trace, named('waiting')[0].span]]);
  expect(JSON.stringify(named('execute_tool')[0].attrs)).toContain('a file');
  expect(new Set(named('attempt').map(s => s.trace)).size).toBe(1);
});

it('traces a one-shot plan, failed or not, and says nothing for a session destroyed or with nothing on', async () => {
  const generate = vi.fn()
    .mockRejectedValueOnce(new Error('CANARY-error'))
    .mockImplementation(async () => plan([task('t1', 1)]));
  const session = makeSession({ planner: { generate }, aiService: {} });
  await expect(session.generatePlan('a goal', ['claude-code'])).rejects.toThrow();
  expect(kit.requests).toEqual([]);

  configure(kit.settings(['traces', 'logs']), {});
  generate.mockRejectedValueOnce(new Error('CANARY-error'));
  await expect(session.generatePlan('CANARY-goal', ['claude-code'])).rejects.toThrow();
  await session.generatePlan('CANARY-goal', ['claude-code']);
  session.destroy();
  await settled();

  const { named } = await sent();
  expect(named('generation').map(s => s.failed)).toEqual([true, false]);
  expect(kit.sent()).not.toContain('CANARY');
});
