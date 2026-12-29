import { resolve } from 'path';
import type { LeftoversResponse, UnmergedLeftover, UnreadableLeftover } from '@ordewell/core';
import type { ApiClient } from '../apiClient';
import { sanitize } from '../tui/ansi';
import { wantsHelp } from '../utils/args';
import { connect, fail } from './shared';

const USAGE = 'Usage: ordewell leftovers [--workspace /path] [--json]';

/** Printed when neither unmerged runs nor unreadable git folders wait in the workspace. */
export const LEFTOVERS_EMPTY = 'Nothing is left over.';

const oneLine = (text: string): string => sanitize(text).replace(/\s+/g, ' ').trim();
const sanitizePath = (text: string): string => sanitize(text).replace(/\n/g, ' ');
const countedTasks = (n: number): string => `${n} ${n === 1 ? 'task' : 'tasks'}`;

/** The list as the daemon sent it, tolerating older daemons that omit `landed` or `checks`. */
function normalizeLeftovers(data: unknown): LeftoversResponse {
  const record = (data && typeof data === 'object' ? data : {}) as { unmerged?: unknown; unreadable?: unknown };
  const rows = <T,>(value: unknown, ok: (row: Record<string, unknown>) => boolean): T[] =>
    Array.isArray(value) ? value.filter((row): row is T => !!row && typeof row === 'object' && ok(row as Record<string, unknown>)) : [];
  const names = (value: unknown): string[] => (Array.isArray(value) ? value.filter((name): name is string => typeof name === 'string') : []);
  return {
    unmerged: rows<UnmergedLeftover>(record.unmerged, (r) => typeof r.sessionId === 'string' && typeof r.goal === 'string' && Array.isArray(r.tasks))
      .map((row) => ({ ...row, tasks: names(row.tasks), landed: names(row.landed), checks: names(row.checks) })),
    unreadable: rows<UnreadableLeftover>(record.unreadable, (r) => typeof r.path === 'string'),
  };
}

/** What of a leftover run the checked-out branch lacks, matching the desktop's Left over wording. */
function unmergedDetailLines(row: UnmergedLeftover): string[] {
  const lines: string[] = [];
  if (row.landed.length > 0) {
    lines.push(`${countedTasks(row.landed.length)} landed but not in your branch: ${row.landed.map(oneLine).join(', ')}.`);
  }
  if (row.tasks.length > 0) {
    lines.push(`${countedTasks(row.tasks.length)} did not land: ${row.tasks.map(oneLine).join(', ')}.`);
  }
  if (lines.length === 0) {
    lines.push('Holds work your branch does not have.');
  }
  if (row.checks.length > 0) {
    lines.push(`Not passed: ${row.checks.map(oneLine).join(', ')}.`);
  }
  return lines;
}

/**
 * Plain-text view of what earlier runs left in the workspace: runs holding
 * unmerged work and folders git can no longer read, plus where to act on them.
 */
export function formatLeftovers(raw: unknown): string {
  const { unmerged, unreadable } = normalizeLeftovers(raw);
  if (unmerged.length === 0 && unreadable.length === 0) return LEFTOVERS_EMPTY;

  const sections: string[] = [];
  if (unmerged.length > 0) {
    const lines = ['Earlier runs with unmerged work'];
    for (const row of unmerged) {
      const goal = oneLine(row.goal);
      lines.push(`  ${oneLine(row.sessionId)}${goal ? `  ${goal}` : ''}`);
      for (const detail of unmergedDetailLines(row)) lines.push(`    ${detail}`);
    }
    sections.push(lines.join('\n'));
  }

  if (unreadable.length > 0) {
    const lines = ['Folders git can no longer read'];
    for (const row of unreadable) {
      lines.push(`  ${sanitizePath(row.path)}`);
      lines.push('    Git can no longer read this folder. It stays until you remove it.');
    }
    sections.push(lines.join('\n'));
  }

  const guidance: string[] = [];
  if (unreadable.length > 0) guidance.push('In the Desktop app, use Left over to Remove a folder.');
  if (unmerged.length > 0) {
    guidance.push('In the Desktop app, a run is under Needs you, or under Left over if none of its work landed.');
    guidance.push('From a shell, open a session with `ordewell sessions load <id>` and run `ordewell merge`.');
  }
  sections.push(guidance.join('\n'));

  return sections.join('\n\n');
}

function parseArgs(subArgs: string[]): { json: boolean; workspace?: string } {
  let json = false;
  let workspace: string | undefined;
  for (let i = 0; i < subArgs.length; i++) {
    const arg = subArgs[i];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--workspace' || arg === '--port') {
      const value = subArgs[++i];
      if (!value || value.startsWith('--')) fail(`Missing value for ${arg}.`, USAGE);
      if (arg === '--workspace') workspace = resolve(value);
      continue;
    }
    if (arg.startsWith('--workspace=')) {
      const value = arg.slice('--workspace='.length);
      if (!value) fail('Missing value for --workspace.', USAGE);
      workspace = resolve(value);
      continue;
    }
    if (arg.startsWith('--port=')) {
      const value = arg.slice('--port='.length);
      if (!value) fail('Missing value for --port.', USAGE);
      continue;
    }
    if (arg.startsWith('-')) fail(`Unknown option: ${arg}`, USAGE);
    fail(USAGE);
  }
  return { json, workspace };
}

/**
 * `ordewell leftovers`: read-only list of earlier runs holding unmerged work
 * and folders git can no longer read. Calls only `workspaces.leftovers` and
 * changes nothing.
 */
export async function handleLeftovers(subArgs: string[], injectedApi?: ApiClient): Promise<void> {
  if (wantsHelp(subArgs)) {
    console.log(USAGE);
    return;
  }
  const { json, workspace } = parseArgs(subArgs);
  const api = await connect(subArgs, injectedApi);
  const leftovers = await api.getLeftovers(workspace);
  if (json) {
    console.log(JSON.stringify(leftovers, null, 2));
    return;
  }
  console.log(formatLeftovers(leftovers));
}
