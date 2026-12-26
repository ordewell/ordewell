import { describe, expect, it } from 'vitest';
import type { RunnerCommand } from '../../models/RunnerCommand';
import type { TaskLogEvent } from '../../models/TaskLog';
import { taskLogHeaderView, type TaskLogHeaderTask } from '../../taskRow';
import type { DisplayBlock } from '../blocks';
import { replayTaskLog } from '../taskLog';
import { EMPTY_TASK_LOG_FOLLOW, followTaskLog } from '../taskLogFollow';
import { taskLogPage, taskLogTail } from '../taskLogPages';

const KB = 1024;
const call = (i: number, output = `Result ${i}. ${'z'.repeat(900)}`): TaskLogEvent[] => [
  { type: 'text', text: `Step ${i}.`, runId: `r${i}` } as TaskLogEvent,
  { type: 'tool_call', id: `c${i}`, name: 'Read', args: `{"file_path":"f${i}"}` } as TaskLogEvent,
  { type: 'tool_result', id: `c${i}`, output, success: true } as TaskLogEvent,
];
const long = (n = 400): TaskLogEvent[] => [{ type: 'turn_start', message: 'Do it.', startedAt: '2026-01-01T00:00:00.000Z' }, ...Array.from({ length: n }, (_, i) => call(i)).flat()];
const ids = (blocks: readonly DisplayBlock[]): string[] => blocks.map(({ id }) => id);

/** Every page of a log laid in front of its end. */
function readBack(events: readonly TaskLogEvent[], then: readonly TaskLogEvent[] = []) {
  const tail = taskLogTail(events, 48 * KB);
  let blocks = [...tail.view.blocks];
  let pages = 0;
  for (let { earlier } = tail; earlier !== undefined; pages++) {
    const page = taskLogPage([...events, ...then], earlier, 48 * KB);
    expect(JSON.stringify(page).length).toBeLessThan(64 * KB);
    blocks = [...page.blocks, ...blocks];
    earlier = page.earlier;
  }
  return { blocks, pages };
}

describe('a task log read from its end', () => {
  it('has its newest blocks first, then each older one once, under the ids the whole log gives them', () => {
    const events = long();
    const tail = taskLogTail(events, 48 * KB);
    expect(JSON.stringify(tail).length).toBeLessThan(64 * KB);
    const whole = replayTaskLog(events);
    expect(tail.view.blocks.at(-1)).toEqual(whole.blocks.at(-1));
    const { blocks, pages } = readBack(events);
    expect(blocks).toEqual(whole.blocks);
    expect(pages).toBeGreaterThan(5);
  });

  it('says which commands the agent loaded, which stand at the log\'s other end', () => {
    const review = { name: 'review', kind: 'skill', description: 'Review the changes' } as const;
    const loaded = (commands: RunnerCommand[]): TaskLogEvent => ({ type: 'runner_loaded', commands, mcpServers: [] });
    const task = { type: 'ai', status: 'in_progress' } as TaskLogHeaderTask;
    const offered = (events: TaskLogEvent[], then: TaskLogEvent[] = []) => {
      const tail = taskLogTail(events, 48 * KB);
      const follow = followTaskLog(followTaskLog(EMPTY_TASK_LOG_FOLLOW, { type: 'loaded', attempt: 1, attempts: [1], events: [], tail }), { type: 'live', attempt: 1, events: then });
      return taskLogHeaderView(task, follow, 0, 1).commands;
    };
    expect(offered([loaded([]), loaded([review]), ...long()])).toEqual([review]);
    // What it loaded since is what it has.
    expect(offered([loaded([review]), ...long()], [loaded([])])).toEqual([]);
    expect(offered([loaded([review]), ...long(), loaded([])])).toEqual([]);
    expect(offered(long())).toEqual([]);
    // Another attempt's agent says for itself what it has.
    const tail = taskLogTail([loaded([review]), ...long()], 48 * KB);
    const next = followTaskLog(followTaskLog(EMPTY_TASK_LOG_FOLLOW, { type: 'loaded', attempt: 1, attempts: [1], events: [], tail }), { type: 'live', attempt: 2, events: call(1) });
    expect(taskLogHeaderView(task, next, 0, 2).commands).toEqual([]);
  });

  it('pages back the same while the log goes on', () => {
    const events = long(200);
    const { blocks } = readBack(events, long(30).slice(1));
    expect(ids(blocks)).toEqual(ids(replayTaskLog(events).blocks));
  });

  it('goes on live from its end as from the whole of it', () => {
    const events = long(200);
    const then: TaskLogEvent[] = [{ type: 'text_delta', text: 'And ', runId: 'z' } as TaskLogEvent, { type: 'text', text: 'And done.', runId: 'z' } as TaskLogEvent, { type: 'turn_end', reason: 'completed' } as TaskLogEvent];
    const tail = taskLogTail(events, 48 * KB);
    const from = (state: Parameters<typeof followTaskLog>[1]) => followTaskLog(followTaskLog(EMPTY_TASK_LOG_FOLLOW, state), { type: 'live', attempt: 1, events: then });
    const short = from({ type: 'loaded', attempt: 1, attempts: [1], events: [], tail });
    const whole = from({ type: 'loaded', attempt: 1, attempts: [1], events });
    expect(short.view.blocks).toEqual(whole.view.blocks.slice(-short.view.blocks.length));
    expect({ ...short.view, blocks: [] }).toEqual({ ...whole.view, blocks: [] });
  });

  it('has what is still open in it, however far back that began, so its end finds it', () => {
    const events = [...long(3), { type: 'subagent_started', subagentId: 'sub', brief: 'Look.' } as TaskLogEvent, ...long(100).slice(1)];
    const tail = taskLogTail(events, 48 * KB);
    expect(tail.view.blocks.some((block) => block.type === 'subagent')).toBe(true);
    const done = followTaskLog(followTaskLog(EMPTY_TASK_LOG_FOLLOW, { type: 'loaded', attempt: 1, attempts: [1], events: [], tail }), { type: 'live', attempt: 1, events: [{ type: 'subagent_finished', subagentId: 'sub', outcome: 'done', digest: 'Seen.' } as unknown as TaskLogEvent] });
    expect(done.view.blocks.filter((block) => block.type === 'subagent')).toMatchObject([{ status: 'done' }]);
  });

  it('is whole when it is short, with nothing older', () => {
    const tail = taskLogTail(long(3), 48 * KB);
    expect(tail.earlier).toBeUndefined();
    expect(tail.view).toEqual(replayTaskLog(long(3)));
  });

  it('lays a page before what it follows on from, once, and drops one of another attempt or place', () => {
    const events = long(200);
    const tail = taskLogTail(events, 48 * KB);
    const held = followTaskLog(EMPTY_TASK_LOG_FOLLOW, { type: 'loaded', attempt: 1, attempts: [1, 2], events: [], tail });
    expect(held.earlier).toBe(tail.earlier);
    const page = { type: 'older', attempt: 1, before: tail.earlier!, ...taskLogPage(events, tail.earlier!, 48 * KB) } as const;
    const next = followTaskLog(held, page);
    expect(ids(next.view.blocks)).toEqual([...ids(page.blocks), ...ids(tail.view.blocks)]);
    expect(next.earlier).toBe(page.earlier);
    expect(followTaskLog(next, page)).toBe(next);
    expect(followTaskLog(held, { ...page, attempt: 2 })).toBe(held);
  });

  it('keeps what was read back when its end is read again', () => {
    const events = long(200);
    const tail = taskLogTail(events, 48 * KB);
    const held = followTaskLog(followTaskLog(EMPTY_TASK_LOG_FOLLOW, { type: 'loaded', attempt: 1, attempts: [1], events: [], tail }), { type: 'older', attempt: 1, before: tail.earlier!, ...taskLogPage(events, tail.earlier!, 48 * KB) });
    const grown = [...events, ...long(5).slice(1)];
    const again = followTaskLog(followTaskLog(held, { type: 'picked', attempt: 1 }), { type: 'loaded', attempt: 1, events: [], tail: taskLogTail(grown, 48 * KB) });
    expect(again.earlier).toBe(held.earlier);
    expect(again.view.blocks).toEqual(replayTaskLog(grown).blocks.slice(-again.view.blocks.length));
    expect(again.view.blocks.length).toBeGreaterThan(held.view.blocks.length);
  });

  it('reads again what was open in what it kept, which may have ended meanwhile', () => {
    const start = [{ type: 'subagent_started', subagentId: 'sub', brief: 'Look.' } as TaskLogEvent, ...long(20).slice(1)];
    const held = followTaskLog(EMPTY_TASK_LOG_FOLLOW, { type: 'loaded', attempt: 1, attempts: [1], events: [], tail: taskLogTail(start, 8 * KB) });
    const now = [...start, { type: 'subagent_finished', subagentId: 'sub', outcome: 'done', digest: 'Seen.' } as unknown as TaskLogEvent];
    let again = followTaskLog(followTaskLog(held, { type: 'picked', attempt: 1 }), { type: 'loaded', attempt: 1, events: [], tail: taskLogTail(now, 8 * KB) });
    while (again.earlier !== undefined) again = followTaskLog(again, { type: 'older', attempt: 1, before: again.earlier, ...taskLogPage(now, again.earlier, 8 * KB) });
    expect(again.view.blocks).toEqual(replayTaskLog(now).blocks);
  });

  it('reads on from a line the log took back', () => {
    const events: TaskLogEvent[] = [...long(20), { type: 'text', text: 'Usage limit reached.', runId: 'limit' } as TaskLogEvent];
    const last = replayTaskLog(events).blocks.at(-1)!.id;
    const failed = [...events, { type: 'error', message: 'Usage limit reached.' } as unknown as TaskLogEvent];
    expect(ids(taskLogPage(failed, last, 1).blocks)).toEqual([replayTaskLog(events).blocks.at(-2)!.id]);
  });

  it('loses nothing behind the usage line, which is last under an early id', () => {
    const used = { type: 'usage', record: { model: 'm', usage: { inputTokens: 5, outputTokens: 5 }, inputTokens: 5, outputTokens: 5 } } as unknown as TaskLogEvent;
    const events = [long(1)[0]!, used, ...long(12).slice(1), { type: 'text', text: 'x'.repeat(60 * KB), runId: 'big' } as TaskLogEvent];
    const whole = replayTaskLog(events).blocks;
    expect(whole.at(-1)!.type).toBe('usage');
    const tail = taskLogTail(events, 2 * KB);
    let blocks = [...tail.view.blocks];
    for (let { earlier } = tail; earlier !== undefined;) { const page = taskLogPage(events, earlier, 2 * KB); blocks = [...page.blocks, ...blocks]; ({ earlier } = page); }
    expect(ids(blocks)).toEqual(ids(whole));
  });
});
