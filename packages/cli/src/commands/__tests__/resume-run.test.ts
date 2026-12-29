import { describe, it, expect, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import http from 'http';
import { tmpdir } from 'os';
import { join } from 'path';
import { ApiClient } from '../../apiClient';
import { wireRoute } from '../../__tests__/wireRoute';

vi.mock('../../utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils')>()),
  readLastSession: () => ({ sessionId: 'session-last', goal: 'build me a parser', runners: ['claude-code'], workspace: '/tmp/ws' }),
}));

function startServer(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<{ port: number; close: () => void }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ port: typeof addr === 'object' && addr ? addr.port : 0, close: () => server.close() });
    });
  });
}

async function capture(fn: () => Promise<void>): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  const logs: string[] = [];
  const errs: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((m: string) => { logs.push(m); });
  const errSpy = vi.spyOn(console, 'error').mockImplementation((m: string) => { errs.push(m); });
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit:${code}`); }) as never);
  let exitCode: number | null = null;
  try {
    await fn();
  } catch (e: unknown) {
    const match = ((e as Error).message || '').match(/^exit:(\d+)$/);
    if (match) exitCode = parseInt(match[1], 10);
    else throw e;
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
    exitSpy.mockRestore();
  }
  return { stdout: logs.join('\n'), stderr: errs.join('\n'), exitCode };
}

/** A daemon that records each request and answers every one with `answer`. */
async function daemon(answer: { status: number; body: unknown }, hits: string[] = []) {
  return startServer((req, res) => {
    req.resume();
    req.on('end', () => {
      hits.push(`${req.method} ${wireRoute(req.url)}`);
      res.writeHead(answer.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(answer.body));
    });
  });
}

const task = (ref: string, title: string) => ({ id: `id-${ref}`, ref, title });
const empty = { landed: [], continued: [], started: [], left: [] };

describe('handleResumeRun', () => {
  it('posts the resume to the last session and prints what each part did', async () => {
    const hits: string[] = [];
    const result = {
      landed: [task('#2', 'Add login')],
      continued: [task('#3', 'Fix tests')],
      started: [task('#4', 'Build')],
      left: [{ ...task('#5', 'Migrate'), kind: 'script', reason: 'It was cut off when Ordewell stopped.' }],
    };
    const srv = await daemon({ status: 200, body: { message: 'x', result } }, hits);
    const { handleResumeRun } = await import('../resume-run');

    const { stdout, exitCode } = await capture(() => handleResumeRun([], new ApiClient(srv.port)));

    expect(hits).toEqual(['POST /api/plans/session-last/resume-run']);
    expect(exitCode).toBeNull();
    expect(stdout.split('\n')).toEqual([
      'Landed the kept work of 1 task, without running it again:',
      '  #2 "Add login"',
      'Continuing 1 task in its saved session:',
      '  #3 "Fix tests"',
      'Started the run: 1 task starts as its dependencies finish:',
      '  #4 "Build"',
      'Not run again (1), for you to decide:',
      '  #5 "Migrate" (script)',
      '    It was cut off when Ordewell stopped.',
      '    To run it again: ordewell retry 5',
    ]);
    srv.close();
  });

  it('takes the session as an argument, and names it in the retry command', async () => {
    const hits: string[] = [];
    const left = [{ ...task('#5', 'Migrate'), kind: 'ops', reason: 'Cut.' }];
    const srv = await daemon({ status: 200, body: { result: { ...empty, left } } }, hits);
    const { handleResumeRun } = await import('../resume-run');

    const { stdout } = await capture(() => handleResumeRun(['session-7'], new ApiClient(srv.port)));

    expect(hits).toEqual(['POST /api/plans/session-7/resume-run']);
    expect(stdout).toContain('To run it again: ordewell retry 5 --session-id session-7');
    srv.close();
  });

  it('resumes the short id from status in the selected workspace', async () => {
    const full = 'session-9a407a988bb0706e009055b784ac2257';
    const hits: string[] = [];
    const srv = await daemon({ status: 200, body: { result: empty } }, hits);
    const ws = mkdtempSync(join(tmpdir(), 'ow-resume-'));
    try {
      const dir = join(ws, '.ordewell', 'sessions');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 's.json'), JSON.stringify({ meta: { id: full } }));
      const { handleResumeRun } = await import('../resume-run');
      await capture(() => handleResumeRun(['84ac2257', '--workspace', ws], new ApiClient(srv.port, ws)));
      expect(hits).toEqual([`POST /api/plans/${full}/resume-run`]);
    } finally {
      srv.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('takes --session-id too', async () => {
    const hits: string[] = [];
    const srv = await daemon({ status: 200, body: { result: empty } }, hits);
    const { handleResumeRun } = await import('../resume-run');

    const { stdout } = await capture(() => handleResumeRun(['--session-id', 'session-8'], new ApiClient(srv.port)));

    expect(hits).toEqual(['POST /api/plans/session-8/resume-run']);
    expect(stdout).toBe('Nothing was left to resume.');
    srv.close();
  });

  it('says nothing started and exits 1 when a dirty checkout held the run, as `ordewell run` does', async () => {
    const blocked = 'Nothing started: your checkout has uncommitted changes. Commit or stash them and run again, or run without isolation.';
    const srv = await daemon({ status: 200, body: { message: blocked, result: { ...empty, blocked } } });
    const { handleResumeRun } = await import('../resume-run');

    const { stdout, exitCode } = await capture(() => handleResumeRun([], new ApiClient(srv.port)));

    expect(stdout).toBe(blocked);
    expect(stdout).not.toContain('Started the run');
    expect(exitCode).toBe(1);
    srv.close();
  });

  it('names Resume run to land a landing again, and retry only as a fresh run', async () => {
    const left = [{ ...task('#1', 'Add parser'), kind: 'landing', reason: 'Its kept work still did not land: git refused it again.' }];
    const srv = await daemon({ status: 200, body: { result: { ...empty, left } } });
    const { handleResumeRun } = await import('../resume-run');

    const { stdout } = await capture(() => handleResumeRun(['session-7'], new ApiClient(srv.port)));

    expect(stdout).toContain('To land it again, without running it: ordewell resume-run session-7');
    expect(stdout).toContain('To run it fresh instead: ordewell retry 1 --session-id session-7');
    expect(stdout).not.toContain('To run it again');
    srv.close();
  });

  it('says why and exits 1 when the daemon refuses', async () => {
    const srv = await daemon({ status: 400, body: { error: 'This session has no plan to resume.', code: 'no_plan' } });
    const { handleResumeRun } = await import('../resume-run');

    const { stderr, stdout, exitCode } = await capture(() => handleResumeRun([], new ApiClient(srv.port)));

    expect(exitCode).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain('This session has no plan to resume.');
    srv.close();
  });
});
