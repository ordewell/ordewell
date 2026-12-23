import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import stringWidth from 'string-width';
import type { Escalation } from '@ordewell/core';
import type { ApiClient } from '../../apiClient';
import { handleRun } from '../run';

type Event = Parameters<Parameters<ApiClient['streamExecution']>[1]>[0];

/**
 * What a terminal of this size holds after what was written to it, scrollback
 * first: cursor up (CUU, which stops at the top row), erase line (EL 2) and
 * autowrap, where a character written in the last column leaves the cursor
 * there until the next one. Colours are ignored.
 */
class Screen {
  private readonly scrollback: string[] = [];
  private readonly grid: string[][] = [[]];
  private row = 0;
  private col = 0;

  constructor(private readonly columns: number, private readonly rows: number) {}

  private lineFeed(): void {
    this.col = 0;
    this.row++;
    if (this.row === this.rows) {
      this.scrollback.push(this.grid.shift()!.join(''));
      this.row--;
    }
    this.grid[this.row] ??= [];
  }

  write(bytes: string): void {
    // eslint-disable-next-line no-control-regex
    for (const piece of bytes.match(/\x1b\[[\d;]*[A-Za-z]|[\s\S]/gu) ?? []) {
      if (piece === '\n') this.lineFeed();
      else if (piece.startsWith('\x1b[') && piece.endsWith('A')) this.row = Math.max(0, this.row - Number(piece.slice(2, -1) || 1));
      else if (piece === '\x1b[2K') this.grid[this.row] = [];
      else if (piece.endsWith('m') && piece.startsWith('\x1b')) continue;
      else if (piece.startsWith('\x1b')) throw new Error(`The screen does not know ${JSON.stringify(piece)}`);
      else {
        const cells = stringWidth(piece);
        if (this.col + cells > this.columns) this.lineFeed();
        const line = this.grid[this.row];
        while (line.length < this.col) line.push(' ');
        line[this.col] = piece;
        for (let i = 1; i < cells; i++) line[this.col + i] = '';
        this.col += cells;
      }
    }
  }

  lines(): string[] {
    return [...this.scrollback, ...this.grid.map((line) => line.join(''))];
  }
}

const task = (id: string, status: string, over: object = {}) => ({ id, status, verdict: null, ...over }) as never;
const started = (title: string): Event => ({ type: 'task_started', taskId: 'x', title, runner: 'claude-code' }) as unknown as Event;
const wait = (kind: 'by-hand' | 'input' | 'on-hold', ref: string, title: string): Escalation => ({
  id: `${kind}:${ref}`, kind, task: { id: `t${ref}`, ref, title }, reason: 'It waits', options: [],
});

const written: string[] = [];
let screen: Screen;
let restoreTerminal: () => void;

/** Stand stderr in for a terminal of this size, or for a file when none is given. */
function output(size?: { columns: number; rows: number }): void {
  restoreTerminal?.();
  const values = { isTTY: size ? true : undefined, columns: size?.columns, rows: size?.rows };
  const before = Object.keys(values).map((key) => [key, Object.getOwnPropertyDescriptor(process.stderr, key)] as const);
  for (const [key, value] of Object.entries(values)) Object.defineProperty(process.stderr, key, { value, configurable: true, writable: true });
  restoreTerminal = () => {
    for (const [key, own] of before) {
      if (own) Object.defineProperty(process.stderr, key, own);
      else Reflect.deleteProperty(process.stderr, key);
    }
  };
  screen = new Screen(size?.columns ?? 500, size?.rows ?? 500);
}

beforeEach(() => {
  written.length = 0;
  const write = (text: string): void => { written.push(text); screen.write(text); };
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { write(String(chunk)); return true; });
  vi.spyOn(console, 'error').mockImplementation((text: string) => write(`${text}\n`));
  vi.spyOn(console, 'log').mockImplementation((text: string) => write(`${text}\n`));
});

afterEach(() => {
  restoreTerminal();
  vi.restoreAllMocks();
});

/** `ordewell run` over these events, the last sent once the start has been answered. */
async function run(events: Event[], message?: string): Promise<string[]> {
  let answered: () => void = () => {};
  const start = new Promise<void>((resolve) => { answered = resolve; });
  const api = {
    getSession: vi.fn().mockResolvedValue({ meta: {}, plan: { pendingTasks: [] } }),
    streamExecution: vi.fn(async (_id: string, onEvent: (e: Event) => void, onReady?: (error?: Error) => void) => {
      onReady?.();
      await start;
      events.slice(0, -1).forEach(onEvent);
      await new Promise((resolve) => setTimeout(resolve, 5));
      onEvent(events[events.length - 1]);
    }),
    executePlan: vi.fn(async () => {
      answered();
      await new Promise((resolve) => setTimeout(resolve, 0));
      return { status: 'running', ...(message ? { message } : {}) };
    }),
  } as unknown as ApiClient;
  await handleRun(['--session-id', 's1'], api);
  return screen.lines();
}

const withText = (lines: string[], text: string): string[] => lines.filter((line) => line.includes(text));

describe('ordewell run redrawing its task lines in a terminal', () => {
  it('keeps every notice, and one line per task below them', async () => {
    output({ columns: 400, rows: 40 });

    const lines = await run([
      { type: 'status_update', tasks: [task('task-0001', 'pending'), task('task-0002', 'pending')] },
      started('Sleep a while'),
      { type: 'status_update', tasks: [task('task-0001', 'in_progress')] },
      { type: 'status_update', tasks: [], escalations: [wait('by-hand', '#2', 'Rotate the key'), wait('input', '#4', 'Pick a name'), wait('on-hold', '#5', 'Migrate')] },
      { type: 'status_update', tasks: [task('task-0003', 'pending')] },
      { type: 'status_update', tasks: [task('task-0001', 'completed')] },
    ], 'The daemon has something to say');

    for (const notice of ['Sleep a while', 'Yours to do: #2', 'Waiting for input: #4', 'On hold: #5', 'The daemon has something to say']) {
      expect(withText(lines, notice), notice).toHaveLength(1);
    }
    expect(lines.slice(-4)).toEqual(['  ✓ #0001 completed', '  ○ #0002 pending', '  ○ #0003 pending', '']);
    expect(withText(lines, '#000')).toHaveLength(3);
  });

  it('erases every row a long line wraps onto, and no notice above them', async () => {
    output({ columns: 31, rows: 40 });
    const failed = { verdict: { outcome: 'fail', reason: '漢字'.repeat(20) } };

    const lines = await run([
      { type: 'status_update', tasks: [task('task-0001', 'failed', failed), task('task-0002', 'pending')] },
      started('Sleep a while'),
      { type: 'status_update', tasks: [task('task-0002', 'in_progress')] },
      { type: 'status_update', tasks: [task('task-0002', 'completed')] },
    ]);

    expect(withText(lines, 'Sleep a while')).toHaveLength(1);
    expect(withText(lines, '#0001')).toHaveLength(1);
    expect(withText(lines, '#0002')).toEqual(['  ✓ #0002 completed']);
    expect(lines.join('').match(/漢/g)).toHaveLength(20);
  });

  it('leaves task lines taller than the terminal as they are, and prints them again below when one changes', async () => {
    output({ columns: 80, rows: 5 });
    const ids = ['1', '2', '3', '4', '5', '6'].map((n) => `task-000${n}`);

    const lines = await run([
      { type: 'status_update', tasks: ids.map((id) => task(id, 'pending')) },
      started('Sleep a while'),
      { type: 'status_update', tasks: [task('task-0006', 'completed')] },
    ]);

    const rows = (last: string): string[] => [...ids.slice(0, 5).map((id) => `  ○ #${id.slice(-4)} pending`), last];
    const first = lines.indexOf('  ○ #0001 pending');
    expect(lines.slice(first)).toEqual([
      ...rows('  ○ #0006 pending'),
      expect.stringContaining('Sleep a while'),
      ...rows('  ✓ #0006 completed'),
      '',
    ]);
  });

  it('prints how the run went below the task lines', async () => {
    output({ columns: 80, rows: 40 });

    const lines = await run([
      { type: 'status_update', tasks: [task('task-0001', 'completed')] },
      { type: 'execution_complete', summary: { total: 1, completed: 1, failed: 0, blocked: 0, skipped: 0 } },
    ]);

    expect(lines.slice(-4)).toEqual(['  ✓ #0001 completed', '', 'Done. 1 completed, 0 failed, 0 blocked.', '']);
  });
});

describe('ordewell run with its output in a file', () => {
  it('moves no cursor, and appends each notice and change', async () => {
    output();

    await run([
      { type: 'status_update', tasks: [task('task-0001', 'pending')] },
      started('Sleep a while'),
      { type: 'status_update', tasks: [task('task-0001', 'completed')] },
    ]);

    // eslint-disable-next-line no-control-regex
    expect(written.join('')).not.toMatch(/\x1b\[\d*[A-LN-Za-ln-z]/);
    expect(screen.lines().slice(-4)).toEqual(['  ○ #0001 pending', expect.stringContaining('Sleep a while'), '  ✓ #0001 completed', '']);
  });
});
