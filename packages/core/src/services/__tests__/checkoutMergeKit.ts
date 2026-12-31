// A session over real git with its agents faked, shared by the tests of what a run and its merge do to a person's checkout.

import { expect, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import type { IRunner } from '../../interfaces/IRunner';
import { createTask, type LegacyPlanState, type Task } from '../../models/Task';
import type { IsolationMergeResult } from '../../interfaces/IWorktreeIsolation';
import { fakeConfig, FakeRunnerSession, patient } from '../../testing';
import type { Session } from '../createSession';
import type { SessionMessage, SessionNotice } from '../SessionMessage';
import { RUN_SETTINGS_DEFAULTS, type GlobalRunSettings } from '../SettingsService';
import { create, git, realpath } from './gitWorktreeIsolationKit';
import { makeSession, taskOf, type SessionOverrides } from './sessionTestKit';

export const USER = { kind: 'user' as const };
export const roots: string[] = [];

export function tempDir(): string {
  const dir = realpath(mkdtempSync(join(tmpdir(), 'ordewell-last-commit-')));
  roots.push(dir);
  return dir;
}

export function write(root: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
}

/** The bytes of all that is the person's in a repository: its files, its index, where HEAD is and the stash. */
export function theirs(root: string): Record<string, string> {
  const held: Record<string, string> = {};
  const walk = (rel: string): void => {
    for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (child === '.git' || child === '.ordewell') continue;
      if (entry.isDirectory()) walk(child);
      else held[child] = readFileSync(join(root, child)).toString('base64');
    }
  };
  walk('');
  return {
    ...held,
    '<index>': readFileSync(join(root, '.git', 'index')).toString('base64'),
    '<HEAD>': `${git(root, 'symbolic-ref', 'HEAD')} ${git(root, 'rev-parse', 'HEAD')}`,
    '<stash>': git(root, 'stash', 'list'),
  };
}

/** {@link theirs} without what a merge or a commit of theirs moves anyway. */
export const filesOf = (held: Record<string, string>) => Object.fromEntries(Object.entries(held).filter(([name]) => name !== '<index>' && name !== '<HEAD>'));

export type Work = (cwd: string, agent: FakeRunnerSession) => void;

/** `agent` runs a git command in `cwd`, as its runner tells of one. */
export function agentGit(agent: FakeRunnerSession, cwd: string, ...args: string[]): string {
  agent.emitEvent({ type: 'tool_call', id: `git-${args.join('-')}`, name: 'Bash', args: { command: `git ${args.map((arg) => (/^[\w.@/-]+$/.test(arg) ? arg : `"${arg}"`)).join(' ')}` } });
  return git(cwd, ...args);
}

/** A session over real git whose agents do `work`; each spawn's own directory is kept. */
export function harness(workspace: string, tasks: Task[], work: Record<string, Work>, saved: Partial<LegacyPlanState> = {}, settings: Partial<GlobalRunSettings> = {}, over: Pick<SessionOverrides, 'aiService'> = {}) {
  const spawned: { taskId: string; cwd: string; saw: string[] }[] = [];
  const messages: SessionMessage[] = [];
  const notices: SessionNotice[] = [];
  const runner: IRunner = {
    spawn: vi.fn(async ({ taskId, cwd }: Parameters<IRunner['spawn']>[0]) => {
      const agent = new FakeRunnerSession(`s${spawned.length}`, taskId);
      spawned.push({ taskId, cwd, saw: readdirSync(cwd).filter((name) => !name.startsWith('.')).sort() });
      setTimeout(() => {
        try {
          work[taskId]?.(cwd, agent);
          agent.reportComplete({ status: 'done', summary: 'Done.' });
        } catch (err) {
          agent.reportComplete({ status: 'failed', summary: String(err), reason: String(err) });
        }
      }, 5);
      return agent;
    }),
    stop: vi.fn(), stopAll: vi.fn(), activeCount: 0,
  };
  const config = fakeConfig({ worktreeIsolation: true });
  const session = makeSession({
    ...over,
    isolation: create({ config }), config, runner, workspaceRoot: () => workspace,
    broadcast: (m) => messages.push(m), onNotice: (n) => notices.push(n),
    settings: () => ({ run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off', ...settings } }),
  });
  session.loadPlan({ tasks, generatedAt: '2026-12-27T00:00:00Z', lastUpdated: '2026-12-27T00:00:00Z', status: 'approved', runners: ['claude-code'], ...saved }, 'goal', workspace, { sessionId: 'session-last0001' });
  return { session, spawned, messages, notices };
}

/** The person's Merge all, as a surface asks for it. */
export async function mergeAll(session: Session): Promise<IsolationMergeResult> {
  const { payload, message } = await session.execute({ command: 'merge_all' }, USER);
  if (payload?.kind !== 'merge') throw new Error(`Merge all did not merge: ${message}`);
  return payload.result;
}

export const change = (id: string, order: number, over: Partial<Task> = {}): Task => createTask({ id, order, title: `Task ${id}`, prompt: `do ${id}`, ...over });
export const merges = (messages: readonly SessionMessage[]) => messages.flatMap((m) => (m.type === 'isolation_merge' ? [m.result] : []));
export const settledRun = (session: Session, id: string) => vi.waitFor(() => {
  expect(taskOf(session, id)?.status).toBe('completed');
  expect(session.isExecuting).toBe(false);
}, { timeout: patient(20_000) });
