import { writeFileSync } from 'fs';
import { homedir } from 'os';
import { flag, readLastSession, workspaceOf, expandSessionId } from '../utils';
import { isInterrupted, statusName, executionSummary, flattenTasks, redactAgentText, REPOSITORY_URL, taskOrderLabel, type Task } from '@ordewell/core';
import { allTasksOf } from '../utils/tasks';
import { ensureDaemon, resolvePort } from '../daemon';
import { ApiClient, type SessionMeta } from '../apiClient';

/**
 * `ordewell report` (docs/sharing-a-run.md): a Markdown summary of a run, built
 * only from the session the daemon holds on this machine. It reads what
 * `ordewell status` reads and sends nothing anywhere: whoever shares it does
 * so by pasting it. What it says is what the plan recorded: no speed, saving
 * or cost claim, since nothing published measures one.
 */
export async function handleReport(subArgs: string[], injectedApi?: ApiClient): Promise<void> {
  const workspace = workspaceOf(subArgs);
  const outputPath = flag(subArgs, '--output');
  const run = flag(subArgs, '--run') ?? 'latest';

  const port = injectedApi ? resolvePort(subArgs) : await ensureDaemon(resolvePort(subArgs));
  const api = injectedApi || new ApiClient(port, workspace);

  const sessionId = run === 'latest' ? await latestSessionId(api, workspace) : expandSessionId(run, workspace);
  if (!sessionId) {
    console.error('No runs found in this workspace. Plan and run something first, or name one with --run <id>.');
    process.exit(1);
  }
  const session = await api.getSession(sessionId, workspace);
  const markdown = renderRunReport(session.meta, session.plan, { workspace });

  if (!outputPath) {
    console.log(markdown);
    return;
  }
  try {
    writeFileSync(outputPath, markdown + '\n');
    console.log(`Wrote ${outputPath}`);
  } catch (err) {
    console.error(`Failed to write ${outputPath}: ${(err as Error).message}`);
    process.exit(1);
  }
}

async function latestSessionId(api: ApiClient, workspace: string): Promise<string | undefined> {
  const sessions = await api.getSessions(workspace);
  const newest = [...sessions].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];
  return newest?.id ?? readLastSession(workspace)?.sessionId;
}

export interface ReportContext {
  /** The checkout the run was in: paths under it read relative to it. */
  workspace: string;
  /** The user's home, for the paths outside the checkout; the machine's own unless a test says. */
  home?: string;
}

export function renderRunReport(meta: Pick<SessionMeta, 'goal'>, plan: Record<string, unknown>, context: ReportContext): string {
  const clean = (text: string): string => scrub(text, context).replace(/\s+/g, ' ').trim();
  const topLevel = allTasksOf(plan);
  const everyTask = flattenTasks(topLevel);
  const counts = executionSummary(everyTask.map((t) => ({ ...t, dependencies: t.dependencies ?? [], subtasks: [] })));
  const unsettled = counts.total - counts.completed - counts.failed - counts.skipped - counts.blocked;
  // The summary's `failed` counts them, as its exit code does.
  const cut = everyTask.filter(isInterrupted).length;

  const lines = [
    '# Ordewell run report',
    '',
    ...meta.goal.split('\n').map((line) => `> ${clean(line)}`),
    '',
    `**Result:** ${counts.completed} passed, ${counts.failed - cut} failed, ${cut > 0 ? `${cut} interrupted, ` : ''}${counts.blocked} blocked, ${counts.skipped} skipped, of ${counts.total} tasks${unsettled > 0 ? ` (${unsettled} not finished: the run is not over)` : ''}`,
    `**Elapsed:** ${elapsedText(everyTask)}`,
    '',
    '## Tasks',
    '',
  ];
  // Markdown counts a numbered list on from its first item, so a list with a gap, or out of sequence, would show other numbers than its tasks have.
  const counted = topLevel.every((task, i) => task.order === i + 1);
  for (const task of topLevel) {
    lines.push(...taskLines(task, taskOrderLabel(task), '', clean, counted));
    for (const sub of task.subtasks ?? []) lines.push(...taskLines(sub, taskOrderLabel(sub, task), '   ', clean));
  }
  lines.push('', `Planned with Ordewell: ${REPOSITORY_URL}`);
  return lines.join('\n');
}

function taskLines(task: Task, label: string, indent: string, clean: (text: string) => string, counted = false): string[] {
  const marker = counted ? `${label}.` : `${indent}- ${label}`;
  const lines = [`${marker} **${clean(task.title)}**: ${statusWord(statusName(task))}. ${agentText(task)}`.trimEnd()];
  const inner = `${indent}   - `;
  const checks = (task.verdict?.checks ?? []).filter((check) => !check.skipped);
  if (checks.length > 0) {
    lines.push(`${inner}Evidence: ${checks.map((check) => `${check.name} ${check.passed ? 'passed' : 'failed'} (${clean(check.detail)})`).join('; ')}`);
  } else if (task.status === 'completed' || task.status === 'failed') {
    lines.push(`${inner}Evidence: no verdict recorded`);
  }
  if (task.handoff?.commit?.subject) lines.push(`${inner}Commit message: ${clean(task.handoff.commit.subject)}`);
  if (task.status === 'skipped' && task.skipReason) lines.push(`${inner}Reason: ${clean(task.skipReason)}`);
  return lines;
}

function statusWord(status: string): string {
  return status === 'completed' ? 'passed' : status.replace(/_/g, ' ');
}

function agentText(task: Task): string {
  if (task.type === 'script') return 'script, no model.';
  if (task.type === 'user') return 'a step for you.';
  if (task.status === 'skipped' && !task.assignedModel) return '';
  return `${task.assignedRunner}, ${task.assignedModel?.modelLabel ?? 'no model recorded'}.`;
}

/** First attempt start to last attempt end across the plan: what the clock read, not a sum of working time. */
function elapsedText(tasks: readonly Task[]): string {
  const starts: number[] = [];
  const ends: number[] = [];
  for (const attempt of tasks.flatMap((t) => t.attemptUsage ?? [])) {
    const start = Date.parse(attempt.startedAt);
    const end = attempt.endedAt ? Date.parse(attempt.endedAt) : NaN;
    if (!Number.isNaN(start)) starts.push(start);
    if (!Number.isNaN(end)) ends.push(end);
  }
  if (starts.length === 0 || ends.length === 0) return 'not recorded';
  const seconds = Math.max(0, Math.round((Math.max(...ends) - Math.min(...starts)) / 1000));
  const [h, m, s] = [Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60), seconds % 60];
  return [h > 0 ? `${h}h` : '', h > 0 || m > 0 ? `${m}m` : '', `${s}s`].filter(Boolean).join(' ');
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * What a pasted report must not carry: a credential, the checkout's absolute
 * path (shown relative to it), or the name of the user's home. A task's own
 * words may hold any of them, so every text of the plan passes through here.
 * Text keeps one line apart from the goal, and an `@name` is broken so a
 * report pasted into a pull request notifies nobody.
 */
function scrub(text: string, { workspace, home = homedir() }: ReportContext): string {
  let out = redactAgentText(text);
  for (const root of [workspace, home].filter((root) => root.length > 1)) {
    // Either slash style: a path in a task's words need not be spelled as the OS resolved the workspace.
    const base = root.replace(/[\\/]+$/, '').split(/[\\/]+/).map(escapeRegExp).join('[\\\\/]+');
    const replacement = root === workspace ? '' : '~/';
    out = out.replace(new RegExp(`${base}[\\\\/]+`, 'g'), replacement).replace(new RegExp(`${base}(?![\\w.-])`, 'g'), root === workspace ? '.' : '~');
  }
  return out
    .replace(/(?:\/Users|\/home)\/[^/\s'"`)]+/g, '~')
    .replace(/[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s'"`)]+/g, '~')
    .replace(/@(?=\w)/g, '@​');
}
