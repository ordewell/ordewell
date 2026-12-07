/**
 * What `ordewell demo` prints (ADR-0079). Plain lines appended to the
 * terminal, never a redrawn frame, so a scrollback holds the whole run and a
 * screen reader reads it in order.
 */

export const SCRIPTED = 'Scripted demo: no real agent ran.';

export interface Painter {
  bold(text: string): string;
  dim(text: string): string;
  green(text: string): string;
  red(text: string): string;
  yellow(text: string): string;
  teal(text: string): string;
}

export function painter(enabled: boolean): Painter {
  const sgr = (open: string) => (text: string) => (enabled ? `\x1b[${open}m${text}\x1b[0m` : text);
  return { bold: sgr('1'), dim: sgr('2'), green: sgr('32'), red: sgr('31'), yellow: sgr('33'), teal: sgr('38;5;37') };
}

export function standInLabel(name: string): string {
  return `scripted runner ${name}`;
}

export function opening(p: Painter, goal: string): string[] {
  return [
    '',
    `${p.teal(p.bold('ordewell demo'))}  ${p.yellow(p.bold(SCRIPTED))}`,
    '',
    'Each runner below is a scripted stand-in that says and writes fixed text.',
    "Ordewell's real plan engine, scheduler and git worktrees run it, in a",
    'throwaway repository that is deleted at the end. No network, no sign-in.',
    '',
    `${p.bold('Goal')}  ${goal}`,
    '',
  ];
}

export interface PlanRow {
  order: number;
  title: string;
  standIn: string;
  after: number[];
  /** The check's fix tasks and how many rounds it may run. */
  loop?: { body: number[]; maxRounds: number };
}

export function planLines(p: Painter, rows: readonly PlanRow[]): string[] {
  const titleWidth = Math.max(...rows.map((row) => row.title.length));
  const runnerWidth = Math.max(...rows.map((row) => standInLabel(row.standIn).length));
  return rows.map((row) => {
    const notes = [
      ...(row.after.length ? [`after ${row.after.map((n) => `#${n}`).join(' ')}`] : ['starts at once']),
      ...(row.loop ? [`repeats with ${row.loop.body.map((n) => `#${n}`).join(' ')} until it passes, up to ${row.loop.maxRounds} rounds`] : []),
    ];
    return `  ${p.bold(`#${row.order}`)} ${row.title.padEnd(titleWidth)}  ${p.teal(standInLabel(row.standIn).padEnd(runnerWidth))}  ${p.dim(notes.join(' · '))}`;
  });
}

export function clock(elapsedMs: number): string {
  const seconds = Math.floor(elapsedMs / 1000);
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

export function eventLine(p: Painter, elapsedMs: number, text: string): string {
  return `${p.dim(clock(elapsedMs))}  ${text}`;
}

export interface ResultRow {
  order: number;
  title: string;
  standIn: string;
  passed: boolean;
  /** How the verdict came: the runner's own report, or for the check, the round it passed in. */
  evidence: string;
}

export interface Outcome {
  rows: readonly ResultRow[];
  integrationBranch: string;
  /** The base branch's history after Merge all, newest first, one commit a line. */
  mainLog: readonly string[];
  elapsedMs: number;
}

export function closing(p: Painter, outcome: Outcome): string[] {
  const passed = outcome.rows.filter((row) => row.passed).length;
  const all = passed === outcome.rows.length;
  return [
    '',
    p.bold('Result'),
    ...outcome.rows.map((row) => `  ${row.passed ? p.green('✓') : p.red('✗')} #${row.order} ${row.title}  ${p.dim(`${standInLabel(row.standIn)} · ${row.evidence}`)}`),
    '',
    `${p.bold('main')} after Merge all of ${outcome.integrationBranch}:`,
    ...outcome.mainLog.map((line) => `  ${p.dim(line)}`),
    '',
    `${all ? p.green(p.bold('Done on evidence:')) : p.red(p.bold('Not done:'))} ${passed} of ${outcome.rows.length} tasks passed, each on its runner's own`,
    `task_complete report, and the check on a real run of the tests. ${clock(outcome.elapsedMs)} in all.`,
  ];
}

/** Said last, whatever happened before it. */
export function runForReal(p: Painter, platform: string): string[] {
  return [
    p.yellow(p.bold(SCRIPTED)),
    'To run for real, install a coding agent such as Claude Code or Codex and',
    'sign in, then install Ordewell and run `ordewell` in your project:',
    '  npm i -g ordewell',
    ...(platform === 'win32' ? [] : ['  curl -fsSL https://ordewell.ai/install.sh | sh']),
    '',
    p.dim('Source and releases: https://github.com/ordewell/ordewell'),
    p.dim('If this was useful, a star there helps others find it. No pressure.'),
    '',
  ];
}
