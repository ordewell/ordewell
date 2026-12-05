import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { leaseFile, type SessionLeaseRecord } from '../../../utils/leaseRecord';
import { callerAncestry, callerInRunnerGroup, liveRunnerGroups } from '../surfaceGuard';

/** ADR-0083 S4, layer 2: a start_plan whose caller runs inside a runner's process group is refused. */

const dirs: string[] = [];
function workspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'surface-guard-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const NOW = Date.parse('2026-12-04T12:00:00.000Z');

function writeLease(ws: string, sessionId: string, record: Partial<SessionLeaseRecord>): void {
  const file = leaseFile(sessionId, ws);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    hostId: 'host-1', pid: 777, since: '2026-12-04T11:00:00.000Z', heartbeatAt: new Date(NOW - 1_000).toISOString(), runnerGroups: [], ...record,
  }));
}

describe('callerInRunnerGroup', () => {
  it('finds a caller whose ancestor leads a runner group, or sits in one', () => {
    const ancestry = [{ pid: 9001, pgid: 9001 }, { pid: 8000, pgid: 4321 }, { pid: 4321, pgid: 4321 }, { pid: 1, pgid: 1 }];
    expect(callerInRunnerGroup(ancestry, [4321], 'darwin')).toBe(true);
    expect(callerInRunnerGroup([{ pid: 9001, pgid: 9001 }, { pid: 8000, pgid: 4321 }], [4321], 'linux')).toBe(true);
    expect(callerInRunnerGroup(ancestry, [5555], 'linux')).toBe(false);
    expect(callerInRunnerGroup([], [4321], 'linux')).toBe(false);
  });

  it('is a no-op on Windows, where no runner groups are recorded', () => {
    expect(callerInRunnerGroup([{ pid: 4321, pgid: 4321 }], [4321], 'win32')).toBe(false);
  });
});

describe('liveRunnerGroups', () => {
  it('reads the runner groups of every live lease in the workspaces, never a host pid', () => {
    const a = workspace();
    const b = workspace();
    writeLease(a, 'session-live', { pid: 777, runnerGroups: [4321, 4322] });
    writeLease(a, 'session-stale', { heartbeatAt: new Date(NOW - 3_600_000).toISOString(), runnerGroups: [999] });
    writeLease(b, 'session-dead-host', { pid: 778, runnerGroups: [998] });
    writeLease(b, 'session-other', { pid: 779, runnerGroups: [5000] });
    const groups = liveRunnerGroups([a, b, path.join(a, 'missing')], { now: () => NOW, alive: (pid) => pid !== 778 });
    expect([...groups].sort()).toEqual([4321, 4322, 5000]);
    expect(groups).not.toContain(777);
  });

  it('finds a host\'s runners from a task\'s worktree or a subfolder of the workspace', () => {
    const root = workspace();
    writeLease(root, 'session-live', { pid: 777, runnerGroups: [4321] });
    const probes = { now: () => NOW, alive: () => true, own: () => [] };
    expect([...liveRunnerGroups([path.join(root, '.ordewell', 'worktrees', 'run1', 'task1')], probes)]).toEqual([4321]);
    expect([...liveRunnerGroups([path.join(root, 'src')], probes)]).toEqual([4321]);
  });
});

describe('callerAncestry', () => {
  const PS = [
    '    1     0     1',
    '  300     1   300',
    '  400   300   400',
    '  500   400   400',
    '  600   500   600',
    '  700     1   700',
  ].join('\n');

  it('walks from this process up to the root, with each process group', async () => {
    const ancestry = await callerAncestry({ platform: 'darwin', pid: 600, ps: async () => PS });
    expect(ancestry).toEqual([
      { pid: 600, pgid: 600 },
      { pid: 500, pgid: 400 },
      { pid: 400, pgid: 400 },
      { pid: 300, pgid: 300 },
      { pid: 1, pgid: 1 },
    ]);
  });

  it('is empty on Windows, without asking ps', async () => {
    let asked = false;
    const ancestry = await callerAncestry({ platform: 'win32', pid: 600, ps: async () => { asked = true; return PS; } });
    expect(ancestry).toEqual([]);
    expect(asked).toBe(false);
  });

  it('is empty when ps fails, so the daemon judges by what it has', async () => {
    expect(await callerAncestry({ platform: 'linux', pid: 600, ps: async () => { throw new Error('no ps'); } })).toEqual([]);
  });
});
