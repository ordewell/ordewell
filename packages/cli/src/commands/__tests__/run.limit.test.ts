import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExecutionSummary, RunLimit } from '@ordewell/core';
import type { ApiClient } from '../../apiClient';
import { handleRun } from '../run';

type Event = Parameters<Parameters<ApiClient['streamExecution']>[1]>[0];

const RESETS_AT = '2099-10-11T20:10:00.000Z';
const LIMITED: RunLimit = { resetsAt: RESETS_AT, runners: [{ runner: 'claude-code', resetsAt: RESETS_AT }] };
const status = (limited?: RunLimit): Event => ({ type: 'status_update', tasks: [], ...(limited ? { limited } : {}) });
const summary: ExecutionSummary = { total: 2, completed: 1, failed: 1, blocked: 0, skipped: 0 };

function daemon() {
  let onEvent: (e: Event) => void = () => {};
  let close: () => void = () => {};
  const calls: string[] = [];
  let limited: RunLimit | undefined;
  const api = {
    getSession: vi.fn(async () => ({ meta: {}, run: { limited } as { limited?: RunLimit }, plan: { pendingTasks: [{ id: 's1', order: 1, title: 'Push', type: 'script', status: 'pending', script: 'git push', dependencies: [] }] } })),
    getSettings: vi.fn().mockResolvedValue({ run: { supervisorLevel: 'watch' } }),
    streamExecution: vi.fn((_id: string, listener: (e: Event) => void, onReady?: (error?: Error) => void) => new Promise<void>((resolve) => {
      onEvent = listener;
      close = resolve;
      setTimeout(() => onReady?.(), 0);
    })),
    executePlan: vi.fn().mockResolvedValue({ status: 'running' }),
    endExecutionStream: vi.fn(() => { calls.push('leave'); close(); }),
    cancelPlannerResend: vi.fn(async () => { calls.push('cancel resend'); throw new Error('nothing waits'); }),
    stopExecution: vi.fn(async () => { calls.push('stop'); return { ok: true }; }),
  };
  return { api: api as unknown as ApiClient & typeof api, calls, send: (...events: Event[]) => events.forEach((e) => { if (e.type === 'status_update') limited = e.limited; onEvent(e); }), close: () => close() };
}

let stdout: string[];
let stderr: string[];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  stdout = [];
  stderr = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { stderr.push(String(chunk)); return true; });
  vi.spyOn(console, 'log').mockImplementation((line: string) => { stdout.push(line); });
  vi.spyOn(console, 'error').mockImplementation((line: string) => { stderr.push(`${line}\n`); });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

async function run(api: ApiClient, ...args: string[]) {
  let returned = false;
  const done = handleRun(['--session-id', 's1', ...args], api).then(() => { returned = true; });
  await vi.advanceTimersByTimeAsync(10);
  return { done, returned: () => returned };
}

describe('ordewell run on a run that stands still on a usage limit', () => {
  it.each([[[]], [['--unattended']]])('goes on following it with %j, as before the option', async (args) => {
    const { api, send, close } = daemon();
    const follower = await run(api, ...args);
    send(status(LIMITED));
    await vi.advanceTimersByTimeAsync(5 * 3_600_000);
    expect(follower.returned()).toBe(false);
    expect(api.stopExecution).not.toHaveBeenCalled();
    close();
    await follower.done;
    expect(process.exitCode).toBeUndefined();
  });

  it('stops it with --stop-on-limit, keeps the planner from going again by itself, and exits 4', async () => {
    const { api, send, calls } = daemon();
    const follower = await run(api, '--stop-on-limit');
    send(status(LIMITED));
    await vi.advanceTimersByTimeAsync(5_000);
    await follower.done;

    expect(process.exitCode).toBe(4);
    expect(calls).toEqual(['leave', 'cancel resend', 'stop']);
    expect(stderr.join('')).toMatch(/Claude Code's usage limit is used up until Oct 1\d, \d.* \S+\.\n/);
    expect(stderr.join('')).toContain('`ordewell resume-run`');
  });

  it('does not stop it for a limit that stands a moment, as between a pause and the start of other work', async () => {
    const { api, send, close } = daemon();
    const follower = await run(api, '--stop-on-limit');
    for (let i = 0; i < 4; i++) {
      send(status(LIMITED));
      await vi.advanceTimersByTimeAsync(1_500);
      send(status());
    }
    await vi.advanceTimersByTimeAsync(60_000);
    expect(follower.returned()).toBe(false);
    close();
    await follower.done;
  });

  it('asks a run that has fallen quiet how it stands, since no update may say so', async () => {
    const { api } = daemon();
    const follower = await run(api, '--stop-on-limit');
    api.getSession.mockResolvedValue({ meta: {}, plan: { pendingTasks: [] }, run: { limited: LIMITED } } as never);
    await vi.advanceTimersByTimeAsync(15_000);
    await follower.done;
    expect(process.exitCode).toBe(4);
    const asked = api.getSession.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api.getSession).toHaveBeenCalledTimes(asked);
  });

  it('does not stop work that began again behind an answer that came late', async () => {
    const { api, send, close, calls } = daemon();
    const follower = await run(api, '--stop-on-limit');
    api.getSession.mockResolvedValueOnce({ meta: {}, plan: { pendingTasks: [] }, run: { limited: LIMITED } } as never);
    send(status());
    // The one stale answer; from then on the daemon says that the run goes on, and no update follows.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).not.toContain('stop');
    expect(follower.returned()).toBe(false);
    close();
    await follower.done;
  });

  it('ends a run whose tasks all ended by how they ended, when only the supervisor\'s closing turn waits for the limit', async () => {
    const { api, send, calls } = daemon();
    api.getSettings.mockResolvedValue({ run: { supervisorLevel: 'act' } });
    const follower = await run(api, '--stop-on-limit', '--json');
    const done: ExecutionSummary = { total: 1, completed: 1, failed: 0, blocked: 0, skipped: 0 };
    send({ type: 'execution_complete', summary: done }, status(LIMITED));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(follower.returned()).toBe(true);
    await follower.done;
    expect(JSON.parse(stdout[0])).toEqual({ sessionId: 's1', outcome: 'done', summary: done });
    expect(process.exitCode).toBeUndefined();
    expect(calls).not.toContain('stop');
    expect(stderr.join('')).toContain('closing turn waits');
  });

  it('is not kept waiting by updates that say the same limit again', async () => {
    const { api, send } = daemon();
    const follower = await run(api, '--stop-on-limit');
    for (let i = 0; i < 5; i++) {
      send(status({ ...LIMITED }));
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(follower.returned()).toBe(true);
    await follower.done;
  });
});

describe('ordewell run --json', () => {
  it('ends with one document on stdout, the scripts and the task lines beside it', async () => {
    const { api, send, close } = daemon();
    const follower = await run(api, '--json');
    send({ type: 'execution_complete', summary }, { type: 'run_concluded', summary });
    close();
    await follower.done;

    expect(stdout).toHaveLength(1);
    expect(JSON.parse(stdout[0])).toEqual({ sessionId: 's1', outcome: 'failed', summary });
    expect(process.exitCode).toBe(2);
    expect(stderr.join('')).toContain('git push');
  });

  it('tells a run that did all its work from one that was stopped', async () => {
    const done: ExecutionSummary = { total: 2, completed: 2, failed: 0, blocked: 0, skipped: 0 };
    for (const [events, document] of [
      [[{ type: 'execution_complete', summary: done }, { type: 'run_concluded', summary: done }], { sessionId: 's1', outcome: 'done', summary: done }],
      [[], { sessionId: 's1', outcome: 'stopped' }],
    ] as [Event[], unknown][]) {
      const { api, send, close } = daemon();
      const follower = await run(api, '--json');
      send(...events);
      close();
      await follower.done;
      expect(JSON.parse(stdout.at(-1)!)).toEqual(document);
      expect(process.exitCode).toBeUndefined();
    }
  });

  it('gives the limit with its reset time as an ISO time', async () => {
    const { api, send } = daemon();
    const follower = await run(api, '--stop-on-limit', '--json');
    send(status({ resetsAt: null, runners: [{ runner: 'claude-code', resetsAt: RESETS_AT }, { runner: 'codex', resetsAt: null }] }));
    await vi.advanceTimersByTimeAsync(5_000);
    await follower.done;
    expect(JSON.parse(stdout[0])).toEqual({ sessionId: 's1', outcome: 'limit', limit: { resetsAt: null, runners: [{ runner: 'claude-code', name: 'Claude Code', resetsAt: RESETS_AT }, { runner: 'codex', name: 'Codex', resetsAt: null }] }, stopped: [] });
  });

  it('gives the waits on a person with --unattended', async () => {
    const { api, send } = daemon();
    const follower = await run(api, '--unattended', '--json');
    send({ type: 'status_update', tasks: [], escalations: [{ id: 'input:t1:1', kind: 'input', task: { id: 't1', ref: '#1', title: 'Migrate' }, reason: 'It asks: which database?', options: [] }] });
    await vi.advanceTimersByTimeAsync(5_000);
    await follower.done;
    expect(JSON.parse(stdout[0])).toEqual({ sessionId: 's1', outcome: 'waits', waits: [{ kind: 'input', task: '1', title: 'Migrate', reason: 'It asks: which database?' }] });
    expect(process.exitCode).toBe(3);
  });
});
