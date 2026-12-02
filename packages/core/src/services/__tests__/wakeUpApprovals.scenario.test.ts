import { describe, expect, it } from 'vitest';
import type { GlobalRunSettings } from '../SettingsService';
import type { GrepOptions, ReadFileOpts, ToolOutcome } from '../../interfaces/IFileSystem';
import type { McpToolReply } from '../mcp/tools';
import { BaseFileSystem } from '../BaseFileSystem';
import { PlannerShellSandbox } from '../sandbox/plannerSandbox';
import { ctx, settled } from './supervisorTestKit';
import { runScenario, task, type PlannerWake } from './scenarioKit';

/**
 * A supervisor wake-up turn's own research, in Guarded, asks what a person
 * would answer: a shell command outside the read-only set. Nobody is at the
 * keyboard during a run, so at Act the request is denied at once with a note
 * the supervisor reads in the tool's answer, and no card is raised; at Watch
 * it is asked on the card as before.
 */

/** The planner's real command gate, with no sandbox, so a command it does not cover is asked or refused on every host. */
class GatedFileSystem extends BaseFileSystem {
  constructor() {
    super(undefined, new PlannerShellSandbox(async () => ({ available: false, notice: 'no sandbox in this test' })));
    (this as unknown as { researchShell: unknown }).researchShell = { file: null, args: [], dialect: 'posix', utilsDir: null };
  }

  ran: string[] = [];
  getWorkspaceRoot(): string { return process.cwd(); }
  protected async readFileImpl(absPath: string, _opts?: ReadFileOpts): Promise<ToolOutcome> { return { success: true, output: absPath, truncated: false }; }
  protected async globImpl(): Promise<ToolOutcome> { return { success: true, output: '', truncated: false }; }
  protected async grepImpl(_p: string, _r: string, _o: GrepOptions): Promise<ToolOutcome> { return { success: true, output: '', truncated: false }; }
  protected async listDirImpl(): Promise<ToolOutcome> { return { success: true, output: '', truncated: false }; }
  protected async execBashImpl(command: string): Promise<ToolOutcome> {
    this.ran.push(command);
    return { success: true, output: 'ran', truncated: false };
  }
}

/** The supervisor's first wake-up runs `npm test` and reports whether the call answered before anything else happened. */
function asksOnce() {
  const seen: { answered?: boolean; reply?: McpToolReply; asked: number } = { asked: 0 };
  const supervisor = async ({ tools }: PlannerWake) => {
    if (seen.asked++ > 0) return 'Noted.';
    let reply: McpToolReply | undefined;
    const call = tools.runCommand!({ command: 'npm test' }, ctx).then((r) => { reply = r; });
    for (let i = 0; i < 5 && !reply; i++) await settled();
    seen.answered = reply !== undefined;
    seen.reply = reply;
    // A call still waiting on a card ends with the turn, as the turn's end withdraws it.
    if (!reply) void call;
    return 'Checked.';
  };
  return { seen, supervisor };
}

async function wakeUpAsks(level: GlobalRunSettings['supervisorLevel']) {
  const fs = new GatedFileSystem();
  const { seen, supervisor } = asksOnce();
  const result = await runScenario({
    workspace: 'non-git',
    supervisorLevel: level,
    autonomy: 'guarded',
    autorun: true,
    // A failure wakes the supervisor. The harness stops at the run's end, which a Watch wake-up comes after,
    // so there a second task holds the run open on its own runner's request, a card of its own.
    plan: level === 'act' ? [task('t1', 1)] : [task('t1', 1), task('t2', 2)],
    runnerScript: { t1: [{ do: 'complete', status: 'failed', reason: 'broke' }], t2: [{ do: 'permission', command: 'make' }, { do: 'complete' }] },
    fsAdapter: fs,
    supervisor,
    horizonMs: 60 * 60_000,
  });
  return { result, seen, fs };
}

describe('a supervisor wake-up turn\'s own approval request, in Guarded', () => {
  it('at Act is denied at once with a note the supervisor reads, and parks on no card', async () => {
    const { result, seen, fs } = await wakeUpAsks('act');

    expect(seen.asked).toBeGreaterThan(0);
    expect(seen.answered).toBe(true);
    expect(seen.reply!.text).toMatch(/^Command not approved: npm test/);
    expect(seen.reply!.text).toContain('Nobody is asked during a wake-up turn at Act');
    expect(fs.ran).toEqual([]);
    // No card came and went: the failure the script leaves standing is the only wait, and not this one's.
    expect(result.messages.filter((m) => m.type === 'approval_request')).toEqual([]);
    expect(result.waits.filter((w) => w.kind === 'approval-card')).toEqual([]);
    expect(result.messages).toContainEqual(expect.objectContaining({ type: 'approval_decided', kind: 'shell_command', granted: false, source: 'unattended' }));
  });

  // Off opens no wake-up turn, so Watch is the level below Act that has one.
  it('at Watch still asks on the card', async () => {
    const { result, seen } = await wakeUpAsks('watch');

    expect(seen.asked).toBeGreaterThan(0);
    expect(seen.answered).toBe(false);
    expect(result.waits).toContainEqual(expect.objectContaining({ kind: 'approval-card', source: 'approval_request', reason: 'npm test' }));
  });
});
