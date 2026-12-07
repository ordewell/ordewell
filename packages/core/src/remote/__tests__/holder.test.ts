import { spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LeaseHost } from '../../services/sessionLease';
import { readRemoteHolder } from '../holder';
import type { Ssh } from '../ssh';

// The scripts are for macOS and Linux remotes (ADR-0084 M11).
const posix = process.platform !== 'win32';

/** The ssh seam, filled by this machine's own `sh` with `home` as the remote user's. */
function shellSsh(home: string): Ssh {
  return {
    run: async (_target, script) => {
      const result = spawnSync('sh', ['-s'], { input: script, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: home } });
      return { code: result.status, stdout: result.stdout, stderr: result.stderr };
    },
    forward: () => { throw new Error('not forwarded here'); },
  };
}

describe.skipIf(!posix)('readRemoteHolder', () => {
  let home = '';
  let workspace = '';
  const hosts: LeaseHost[] = [];

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'remote-holder-')));
    workspace = join(home, "it's a $(touch pwned) project");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(join(home, '.ordewell'));
  });
  afterEach(() => {
    for (const host of hosts.splice(0)) host.releaseAll();
    rmSync(home, { recursive: true, force: true });
  });

  /** A lease as a live TUI daemon writes it, held by this test's process. */
  function holdAsTui(sessionId: string, port = 49213): LeaseHost {
    const host = new LeaseHost();
    host.describe({ kind: 'daemon', port, ownerPid: 48120 });
    hosts.push(host);
    host.lease(() => {}).claim(sessionId, workspace);
    return host;
  }

  it('reads the lease there and the token of the holder it names', async () => {
    holdAsTui('s1');
    writeFileSync(join(home, '.ordewell', 'server-49213.token'), 'tui-token\n');
    writeFileSync(join(home, '.ordewell', 'server-3742.token'), 'shared-token\n');

    const read = await readRemoteHolder(shellSsh(home), 'devbox', workspace, 's1');

    expect(read).toMatchObject({
      ok: true,
      record: { pid: process.pid, host: { kind: 'daemon', port: 49213, ownerPid: 48120 } },
      token: 'tui-token',
    });
  });

  const nobody = { ok: true, record: null };

  it('finds no holder where there is no lease, and once the holder lets go', async () => {
    expect(await readRemoteHolder(shellSsh(home), 'devbox', workspace, 's1')).toEqual(nobody);
    holdAsTui('s1').releaseAll();
    expect(await readRemoteHolder(shellSsh(home), 'devbox', workspace, 's1')).toEqual(nobody);
  });

  it('judges the holder by that machine: a pid gone there, or a heartbeat long past, is no holder', async () => {
    const gone = spawnSync('sh', ['-c', 'echo $$'], { encoding: 'utf8' }).stdout.trim();
    const now = new Date().toISOString();
    const lease = (fields: object): void => {
      const dir = join(workspace, '.ordewell', 'sessions', 's1');
      mkdirSync(dir, { recursive: true });
      const record = { hostId: 'h', pid: process.pid, host: { kind: 'daemon', port: 49213 }, since: now, heartbeatAt: now, runnerGroups: [], ...fields };
      writeFileSync(join(dir, 'lease.json'), JSON.stringify(record, null, 2));
    };

    lease({ pid: Number(gone) });
    expect(await readRemoteHolder(shellSsh(home), 'devbox', workspace, 's1')).toEqual(nobody);
    lease({ heartbeatAt: new Date(Date.now() - 10 * 60_000).toISOString() });
    expect(await readRemoteHolder(shellSsh(home), 'devbox', workspace, 's1')).toEqual(nobody);
  });

  it('keeps the holder when its token file is not there', async () => {
    holdAsTui('s1');
    const read = await readRemoteHolder(shellSsh(home), 'devbox', workspace, 's1');
    expect(read).toMatchObject({ ok: true, record: { host: { port: 49213 } } });
    expect(read).not.toHaveProperty('token');
  });

  it('says the machine could not be asked, which is not the same as nobody holding it', async () => {
    const down: Ssh = {
      run: async () => ({ code: 255, stdout: '', stderr: 'ssh: connect to host devbox port 22: Operation timed out' }),
      forward: () => { throw new Error('not forwarded here'); },
    };
    expect(await readRemoteHolder(down, 'devbox', workspace, 's1')).toMatchObject({ ok: false, message: expect.stringContaining('devbox') });
  });
});

describe('readRemoteHolder, a folder on a Windows machine', () => {
  it('reads the lease at that machine\'s own path, with PowerShell', async () => {
    const calls: Array<{ script: string; command?: readonly string[] }> = [];
    const ssh: Ssh = {
      run: async (_target, script, options) => {
        calls.push({ script, command: options?.command });
        return { code: 0, stdout: 'ordewell-remote none\n', stderr: '' };
      },
      forward: () => { throw new Error('not forwarded here'); },
    };
    expect(await readRemoteHolder(ssh, 'winbox', 'C:\\code\\app', 's1')).toEqual({ ok: true, record: null });
    expect(calls[0]?.command?.[0]).toBe('powershell');
    expect(calls[0]?.script).toContain("'C:\\code\\app\\.ordewell\\sessions\\s1\\lease.json'");
  });
});
