import { lastServedModel, type TaskLogEvent } from '../models/TaskLog';
import type { RunnerCommand } from '../models/RunnerCommand';
import type { DisplayBlock, RunnerLoadedBlock } from './blocks';
import { replayTaskLog, type TaskLogView } from './taskLog';

/*
 * One attempt's log read from its end (ADR-0090, "Reading back"). A page is
 * cut from the drawn blocks and not from the events, since an event may finish
 * what began long before it. A log only grows, so a block keeps the id a
 * replay gives it, and that id is the place an older page is asked by.
 */

/** The end of a log: the view as a replay of the whole leaves it, with the newest of its blocks. */
export interface TaskLogTail {
  view: TaskLogView;
  /** The oldest block here, when older ones were left out: they are asked for with it as `before`. */
  earlier?: string;
  /** The model the attempt's own calls last ran on, which only the events say. */
  model?: string;
  /** What the agent offers to run, where its block for that is older than the end. */
  commands?: readonly RunnerCommand[];
}

/** The newest of the blocks before one. */
export interface TaskLogPage {
  blocks: readonly DisplayBlock[];
  /** As {@link TaskLogTail.earlier}. */
  earlier?: string;
}

/** What is still open goes with the end however far back it began, up to so many times a page: what ends it looks for it there. */
const MOST_OPEN = 4;

export function taskLogTail(events: readonly TaskLogEvent[], bytes: number): TaskLogTail {
  const view = replayTaskLog(events);
  const model = lastServedModel(events);
  const page = newest(view.blocks, bytes, Math.max(view.blocks.findIndex(isOpen), 0), view.blocks.some(isOpen));
  const loaded = page.blocks.some(isLoaded) ? undefined : view.blocks.filter(isLoaded).at(-1);
  return { view: { ...view, blocks: page.blocks }, ...(loaded ? { commands: loaded.commands } : {}), ...(page.earlier === undefined ? {} : { earlier: page.earlier }), ...(model === undefined ? {} : { model }) };
}

/** `before` may be a line the log took back since, as one a failure repeated: then it is what was drawn before that. */
export function taskLogPage(events: readonly TaskLogEvent[], before: string, bytes: number): TaskLogPage {
  const { blocks } = replayTaskLog(events);
  const placeOf = (id: string): number => Number(id.slice(1));
  const held = blocks.findIndex(({ id }) => id === before);
  // The usage line keeps the id it began with and stays last, so its own says nothing of where it is.
  const from = held >= 0 ? held : blocks.findIndex(({ id, type }) => type !== 'usage' && placeOf(id) > placeOf(before));
  return newest(from < 0 ? blocks : blocks.slice(0, from), bytes);
}

function newest(blocks: readonly DisplayBlock[], most: number, open = 0, anyOpen = false): TaskLogPage {
  let bytes = 0;
  let from = blocks.length;
  while (from > 0) {
    bytes += JSON.stringify(blocks[from - 1]).length;
    // The newest goes whatever its size, and the usage line under it is not that.
    if (blocks.slice(from).some(({ type }) => type !== 'usage') && bytes > (anyOpen && from > open ? MOST_OPEN * most : most)) break;
    from--;
  }
  return { blocks: blocks.slice(from), ...(from > 0 ? { earlier: blocks[from]!.id } : {}) };
}

const isLoaded = (block: DisplayBlock): block is RunnerLoadedBlock => block.type === 'runner_loaded';

export function isOpen(block: DisplayBlock): boolean {
  switch (block.type) {
    case 'message': case 'thinking': return block.streaming === true;
    case 'tool': case 'approval': return block.status === 'pending';
    case 'subagent': case 'command': return block.status === 'running';
    default: return false;
  }
}
