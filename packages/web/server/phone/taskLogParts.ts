import type { Context } from 'hono';
import { taskLogForSurface, taskLogPage, taskLogTail, type TaskLogEvent, type TaskLogResponse } from '@ordewell/core';

/** One screenful and some of a log, as JSON: what a chat's page is. */
const PAGE_BYTES = 48 * 1024;

/** One attempt's log as it was asked for: whole, or for a client that reads it from its end (`blocks`), that end or the page `before` a block. */
export function taskLogAnswer(c: Context, attempt: number, events: readonly TaskLogEvent[]): Omit<TaskLogResponse, 'position'> {
  const shown = taskLogForSurface(events);
  if (c.req.query('blocks') !== '1') return { attempt, events: shown };
  const before = c.req.query('before');
  return { attempt, events: [], ...(before === undefined ? { tail: taskLogTail(shown, PAGE_BYTES) } : { page: taskLogPage(shown, before, PAGE_BYTES) }) };
}
