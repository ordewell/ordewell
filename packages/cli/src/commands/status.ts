import { assignmentFlagText } from '../tui/blocks';
import { writeFileSync } from 'fs';
import { flag, hasFlag, readLastSession, workspaceOf } from '../utils';
import { iconFor, sessionGoalPreview, taskIcon, sessionStatusWord } from '../utils/output';
import { blockedByLabel, canContinue, handoffBaseLine, holdLabel, redoneByLabel, isInterrupted, isolationViewOfPlan, loopRowParts, planBlocks, repairWaitLabel, scriptTaskText, skippedLabel, flattenTasks, taskRowView, tasksTotalText, usageText, waitsForApproval, walkPlan, type ApprovalRecord, type AssignmentScope, type BlockingSubject, type RunTask, type RunView, type Task } from '@ordewell/core';
import { allTasksOf } from '../utils/tasks';
import { limitAnswers } from '../utils/limitAnswers';
import { sanitize } from '../tui/ansi';
import { wholeTitle } from './belowRoot';
import { ensureDaemon, resolvePort } from '../daemon';
import { ApiClient, type SessionMeta } from '../apiClient';
import { taskHandoffLines } from './taskHandoff';
import { listedStatusWord, sessionEnabledRunners } from './shared';
import { childLines, readChildPlans, summaryLines, waitLines, type ChildPlans } from './delegatedStatus';

export async function handleStatus(subArgs: string[], injectedApi?: ApiClient): Promise<void> {
  const sessionId = flag(subArgs, '--session-id');
  const workspace = workspaceOf(subArgs);
  const outputPath = flag(subArgs, '--output');
  // --output implies JSON: writing the human table to a file helps nobody.
  const asJson = hasFlag(subArgs, '--json') || Boolean(outputPath);

  const port = injectedApi ? resolvePort(subArgs) : await ensureDaemon(resolvePort(subArgs));
  const api = injectedApi || new ApiClient(port, workspace);

  if (sessionId) {
    const session = await api.getSession(sessionId, workspace);
    if (asJson) {
      emitJson(session, outputPath);
      return;
    }
    const delegates = flattenTasks(allTasksOf(session.plan)).some((t) => t.type === 'delegated');
    const [runnerScope, childPlans, statusWord] = await Promise.all([
      assignmentScope(api, sessionId, workspace),
      delegates ? readChildPlans(api, sessionId) : undefined,
      listedStatusWord(api, session.meta, workspace),
    ]);
    printOneSession(sessionId, session.meta, statusWord, session.plan, runnerScope, session.run, childPlans, commandScope(subArgs, sessionId, workspace));
  } else {
    const sessions = await api.getSessions(workspace);
    if (asJson) {
      emitJson(sessions, outputPath);
      return;
    }
    if (sessions.length === 0) {
      console.log(`No sessions found in ${workspace}.`);
      return;
    }
    console.log(`${sessions.length} session(s):\n`);
    for (const s of sessions) {
      console.log(`  ${s.id.slice(-8)}  ${sessionStatusWord(s).padEnd(13)}  ${s.taskCount} tasks  ${(s.runners || []).join(',').padEnd(12)}  ${sessionGoalPreview(s.goal, 60)}`);
    }
    const last = readLastSession(workspace);
    if (last) {
      console.log(`\n  Last active: ${last.sessionId.slice(-8)} ("${sessionGoalPreview(last.goal, 50)}")`);
    }
    console.log(`\n  API server: http://127.0.0.1:${port}`);
  }
}

function emitJson(payload: unknown, outputPath?: string): void {
  const json = JSON.stringify(payload, null, 2);
  if (!outputPath) {
    console.log(json);
    return;
  }
  try {
    writeFileSync(outputPath, json + '\n');
    console.log(`Wrote ${outputPath}`);
  } catch (err) {
    console.error(`Failed to write ${outputPath}: ${(err as Error).message}`);
    process.exit(1);
  }
}

/** What a command printed here needs to reach this session: `ordewell checkpoint` acts on the last one unless told. */
function commandScope(subArgs: string[], sessionId: string, workspace: string): string {
  return readLastSession(workspace)?.sessionId === sessionId ? workspaceScope(subArgs) : namedScope(subArgs, sessionId);
}

/** The same for a command that may be run after another plan was made here: it always names the session. */
export const namedScope = (subArgs: string[], sessionId: string): string => ` --session-id ${sessionId}${workspaceScope(subArgs)}`;

function workspaceScope(subArgs: string[]): string {
  const named = flag(subArgs, '--workspace');
  return `${named ? ` --workspace ${/\s/.test(named) ? JSON.stringify(named) : named}` : ''}`;
}

/**
 * The session's runners (ADR-0086) and the models the user allows, read as the
 * TUI reads them, so a task outside them is flagged here as on every surface
 * (ADR-0043). A daemon
 * that cannot say leaves the rows unflagged rather than the status unprinted.
 * The models are those the daemon holds, as a session's own scope reads them:
 * asking it to discover would wait on every runner's CLI, a broken one for
 * tens of seconds, on the first status after a daemon starts.
 */
async function assignmentScope(api: ApiClient, sessionId: string, workspace: string): Promise<AssignmentScope | undefined> {
  try {
    const [runners, settings, models] = await Promise.all([api.getRunners(workspace, { sessionId }), api.getSettings(), api.getModels({ cached: true })]);
    // With no runners listed, every task would read as on one switched off.
    if (!Array.isArray(runners.runners) || runners.runners.length === 0) return undefined;
    return {
      enabledRunners: sessionEnabledRunners(sessionId, workspace, runners),
      allowlist: settings.modelAllowlist ?? {},
      models: models.modelsByRunner ?? {},
    };
  } catch {
    return undefined;
  }
}

function printOneSession(
  sessionId: string,
  meta: SessionMeta,
  statusWord: string,
  plan: Record<string, unknown>,
  runnerScope: AssignmentScope | undefined,
  run: RunView | undefined,
  childPlans: ChildPlans | undefined,
  scope: string,
): void {
  const allTasks = allTasksOf(plan);
  const everyTask = flattenTasks(allTasks);
  // The tree, not the flat list: a subtask is held to its ancestors' dependencies too (ADR-0034).
  const asSubjects = (tasks: readonly Task[]): BlockingSubject[] =>
    tasks.map((t) => ({ ...t, dependencies: t.dependencies ?? [], subtasks: asSubjects(t.subtasks ?? []) }));
  const { blocked, repeating } = planBlocks(asSubjects(allTasks));
  // A hold is live session state; a saved plan has none, and a surface does not rebuild one from it.
  const holds = new Map<string, string>();
  const repairs = new Map<string, string>();
  const stranded = new Set<string>();
  const live = new Map<string, RunTask>();
  for (const { task } of walkPlan(run?.tasks ?? [])) {
    live.set(task.id, task);
    if (task.holdReason) holds.set(task.id, task.holdReason);
    if (task.loopStranded) stranded.add(task.id);
    if (task.isolation?.state === 'conflict' && task.isolation.repairWaits) repairs.set(task.id, repairWaitLabel(task.isolation.repairWaits));
  }
  // A session the daemon does not hold has no run, so nothing will run a check between rounds (ADR-0053).
  if (!run) for (const id of repeating) stranded.add(id);
  // A check between rounds is stored failed, and no failure while its loop goes on (ADR-0045 L3).
  const goesOn = (id: string) => repeating.has(id) && !stranded.has(id);
  // Nor is one a restart cut off, which is counted apart (ADR-0081).
  const count = (status: string) => everyTask.filter((t) => (t.status === status && !(status === 'failed' && (goesOn(t.id) || isInterrupted(t)))) || (status === 'blocked' && blocked.has(t.id))).length;

  console.log(`Session:  ${sessionId}`);
  console.log(`Goal:     ${sessionGoalPreview(meta.goal, 200)}`);
  console.log(`Runner:   ${(meta.runners || []).join(', ')}  |  Status: ${statusWord}`);
  console.log(`Phase:    ${plan?.phase || 'unknown'}  |  Created: ${meta.createdAt}`);
  const isolation = isolationViewOfPlan(plan);
  if (isolation) console.log(`Base:     ${handoffBaseLine(isolation.handoff, 8)}`);
  const cut = everyTask.filter((t) => isInterrupted(t) && !goesOn(t.id)).length;
  console.log(`Tasks:    ${everyTask.length} total  |  ${count('completed')} done  |  ${count('failed')} failed  |  ${cut > 0 ? `${cut} interrupted  |  ` : ''}${count('in_progress')} running  |  ${count('blocked')} blocked  |  ${count('skipped')} skipped\n`);

  const total = tasksTotalText(allTasks);
  if (total) console.log(total);
  const record = servedApprovalRecord(plan);
  const approval = (row: { waitsForApproval: string | null }, ref: string) => (row.waitsForApproval
    ? `${row.waitsForApproval}: \`ordewell force-start ${ref}\` approves it, \`ordewell run\` approves all`
    : null);
  for (const { task: t, parent, ancestors, label } of walkPlan(allTasks)) {
    const indent = '  '.repeat(ancestors.length + 1);
    const detailIndent = `${indent}    `;
    const model = t.assignedModel ? ` (${t.assignedModel.modelLabel})` : '';
    const shortId = (t.id ?? '').slice(-8);
    const row = taskRowView({ ...t, dependencies: t.dependencies ?? [], waitsForApproval: waitsForApproval(t, record), holdReason: holds.get(t.id), loopStranded: stranded.has(t.id) }, { parent, tasks: allTasks, runnerScope });
    const icon = blocked.has(t.id) ? iconFor('blocked') : goesOn(t.id) ? iconFor('pending') : taskIcon(t);
    console.log(`${indent}${parent ? label : label.padStart(2)}. ${icon} [${shortId}]${row.kind === 'script' ? ' [SCR]' : row.kind === 'delegated' ? ' [SUB]' : row.research ? ' [RES]' : ''} ${wholeTitle(t.title)}${model}`);
    // What the user approves and what runs: the body as the plan holds it, not a summary (ADR-0035).
    if (t.type === 'script') {
      for (const line of scriptTaskText(t).split('\n')) console.log(line ? `${detailIndent}${line.replace(/\t/g, '    ')}` : '');
    }
    if (row.status === 'interrupted' && !row.redoneBy && !goesOn(t.id)) console.log(`${detailIndent}Interrupted`);
    const waiting = approval(row, label);
    if (waiting) console.log(`${detailIndent}${waiting}`);
    if (row.holdReason) console.log(`${detailIndent}${sanitize(holdLabel(row.holdReason))}`);
    if (repairs.has(t.id)) console.log(`${detailIndent}${repairs.get(t.id)}`);
    if (row.assignmentFlag) console.log(`${detailIndent}⚠ ${assignmentFlagText(row)}`);
    if (row.blockedBy) console.log(`${detailIndent}${blockedByLabel(row.blockedBy)}`);
    if (row.redoneBy) console.log(`${detailIndent}${redoneByLabel(row.redoneBy)}`);
    if (row.loop) console.log(`${detailIndent}↻ ${loopRowParts(row.loop).join(' · ')}`);
    if (row.status === 'skipped') console.log(`${detailIndent}${sanitize(skippedLabel(row.skipReason))}`);
    const usage = row.usage && usageText(row.usage);
    if (usage) console.log(`${detailIndent}${usage}`);
    const liveTask = live.get(t.id);
    const delegated = row.kind === 'delegated';
    const answers = {
      checkpoint: liveTask?.atLimit ? `The token limit you set: ${limitAnswers(label, scope)}` : `\`ordewell checkpoint ${label} approve|reject [reason]${scope}\` answers it${delegated ? ' (approve takes --answer <words> and --raise <tokens>)' : ''}.`,
      other: `\`ordewell tui\`, then \`/open ${label}\`, answers it.`,
      paused: `It does not resume by itself: ${canContinue(t) ? `\`ordewell continue ${label} "<message>"${scope}\` resumes it` : `\`ordewell retry ${label}${scope}\` starts it again`} once the limit has reset.`,
    };
    for (const line of [
      ...summaryLines({ type: t.type ?? 'ai', goal: t.goal, handoff: t.handoff, delegation: liveTask?.delegation }),
      ...waitLines(liveTask ?? t, run?.escalations ?? [], answers),
      ...(delegated && childPlans ? childLines(childPlans, sessionId, t, [label], scope) : []),
    ]) console.log(`${detailIndent}${line}`);
    if (t.handoff && (t.status === 'completed' || t.status === 'failed')) {
      for (const line of taskHandoffLines(t.handoff, detailIndent)) console.log(sanitize(line));
    }
  }
}

/** The approval record the daemon serves with the plan; one it lacks reads as no approval, which singles nothing out. */
function servedApprovalRecord(plan: Record<string, unknown>): ApprovalRecord {
  const approvedTasks = Array.isArray(plan?.approvedTasks) ? plan.approvedTasks.filter((id): id is string => typeof id === 'string') : undefined;
  return { approved: plan?.approved === true, ...(approvedTasks ? { approvedTasks } : {}) };
}
