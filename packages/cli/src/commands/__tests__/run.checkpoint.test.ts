import { describe, it, expect, vi } from 'vitest';
import type { ApiClient } from '../../apiClient';
import { handleRun } from '../run';

type Event = Parameters<Parameters<ApiClient['streamExecution']>[1]>[0];

describe('ordewell run when a task asks a checkpoint', () => {
  const said = async (...asked: Event[]): Promise<string> => {
    const script: Event[] = [...asked, { type: 'execution_complete', summary: { total: 1, completed: 1, failed: 0, blocked: 0, skipped: 0 } }];
    const api = {
      getSession: vi.fn().mockResolvedValue({ meta: {}, plan: { pendingTasks: [] } }),
      streamExecution: vi.fn((_id: string, onEvent: (e: Event) => void, onReady?: (error?: Error) => void) => new Promise<void>((resolve) => {
        setTimeout(() => onReady?.(), 0);
        setTimeout(() => { script.forEach(onEvent); resolve(); }, 5);
      })),
      executePlan: vi.fn().mockResolvedValue({ status: 'running' }),
    } as unknown as ApiClient;
    const written: string[] = [];
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { written.push(String(chunk)); return true; });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      await handleRun(['--session-id', 's1'], api);
    } finally {
      stderr.mockRestore();
      log.mockRestore();
    }

    return written.join('');
  };

  it('names the task, its question, and the command that answers it', async () => {
    // A daemon that cannot say the level or the plan: the task's id stands in for its reference.
    expect(await said({ type: 'checkpoint', taskId: 't1', taskTitle: 'Migrate the schema', summary: 'Drop the users table?\nIt holds 40k rows.' })).toContain('· Checkpoint: t1 Migrate the schema: Drop the users table?: `ordewell checkpoint t1 approve|reject [reason]` answers it.\n');
  });

  it('says what each answer does at the token limit the person set', async () => {
    const out = await said({ type: 'checkpoint', taskId: 't1', taskTitle: 'Parser', summary: '"Parser" reached your limit of 2 million tokens for one subplanner.', atLimit: true });
    expect(out).toContain('· Token limit: t1 "Parser" reached your limit of 2 million tokens for one subplanner. `ordewell checkpoint t1 approve` continues it with the same amount again, and `ordewell checkpoint t1 reject` stops it there.\n');
  });

  it('says once a question a subplanner left to the person, by its place in the tree', async () => {
    const wait = { type: 'status_update', tasks: [], escalations: [{
      id: 'below:c2:t1:0:x', kind: 'checkpoint', task: { id: 't1', ref: '1/2:#3', title: 'Pick a table' }, plan: { sessionId: 'c2', node: '1/2', titles: ['Parser', 'Nested'] },
      reason: 'Checkpoint: Old or new? Its subplanner has not answered it.', options: [],
    }] } as Event;
    const out = await said(wait, wait);

    expect(out.match(/Pick a table/g)).toHaveLength(1);
    expect(out).toContain('· 1/2:#3 Pick a table: Checkpoint: Old or new? Its subplanner has not answered it: `ordewell checkpoint 1/2:#3 approve|reject [reason]` answers it.\n');
  });

  it('says the control characters of what a runner asks to do, or asks, too', async () => {
    const wait = (kind: string, reason: string) => ({ id: `${kind}:t1:1`, kind, task: { id: 't1', ref: '#1', title: 'Build' }, reason, options: [] });
    const out = await said({ type: 'status_update', tasks: [], escalations: [wait('approval', 'Its runner asks: Bash(a \x1b]0; b)'), wait('input', 'It asks: \u202ewhich?')] } as unknown as Event);

    expect(out).toContain('· Waiting for approval: #1 Build: Its runner asks: Bash(a <U+001B>]0; b)');
    expect(out).toContain('· Waiting for input: #1 Build: It asks: <U+202E>which?');
  });

  it('starts no line of its own with the words of a title, a request or a question', async () => {
    const wait = (kind: string, title: string, reason: string) => ({ id: `${kind}:t1:1`, kind, task: { id: 't1', ref: '#1', title }, reason, options: [] });
    const out = await said({ type: 'status_update', tasks: [], escalations: [
      wait('approval', 'Build\n\x1b[2Kit', 'Its runner asks: Bash(a\nb)'), wait('input', 'Build', 'It asks: Which?\nOld or new?'), wait('on-hold', 'Build', 'On hold: held\x1b[1A back'),
    ] } as unknown as Event);

    expect(out).toContain('· Waiting for approval: #1 Build it: Its runner asks: Bash(a\n    b): ');
    expect(out).toContain('· Waiting for input: #1 Build: It asks: Which?\n    Old or new?: ');
    expect(out).toContain('· On hold: #1 Build: held back: ');
  });

  it('says the control characters of a question too, in the root\'s plan and below it', async () => {
    const out = await said(
      { type: 'checkpoint', taskId: 't1', taskTitle: 'Migrate the schema', summary: 'open\tosc \x1b]0; tail' },
      { type: 'status_update', tasks: [], escalations: [{
        id: 'below:c2:t1:0:x', kind: 'checkpoint', task: { id: 't1', ref: '1/2:#3', title: 'Pick a table' }, plan: { sessionId: 'c2', node: '1/2', titles: ['Parser', 'Nested'] },
        reason: 'Checkpoint: Old \u202eor new?', options: [],
      }] } as Event,
    );

    expect(out).toContain('Migrate the schema: open osc <U+001B>]0; tail: `ordewell checkpoint t1');
    expect(out).toContain('Pick a table: Checkpoint: Old <U+202E>or new?: `ordewell checkpoint 1/2:#3');
  });
});

describe('ordewell run when the daemon drops mid-run', () => {
  it('reports the lost connection and exits non-zero', async () => {
    const api = {
      getSession: vi.fn().mockResolvedValue({ meta: {}, plan: { pendingTasks: [] } }),
      streamExecution: vi.fn((_id: string, _onEvent: unknown, onReady?: (error?: Error) => void) => new Promise<'lost'>((resolve) => {
        setTimeout(() => onReady?.(), 0);
        setTimeout(() => resolve('lost'), 5);
      })),
      executePlan: vi.fn().mockResolvedValue({ status: 'running' }),
    } as unknown as ApiClient;
    const errors: string[] = [];
    const error = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.join(' ')); });
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);

    try {
      await expect(handleRun(['--session-id', 's1'], api)).rejects.toThrow('exit 1');
    } finally {
      error.mockRestore();
      exit.mockRestore();
    }

    expect(errors.join('\n')).toContain('Lost the connection to the daemon');
  });
});
