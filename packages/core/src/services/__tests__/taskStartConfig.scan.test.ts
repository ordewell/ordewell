import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { configHoldReason, TaskStartConfig, type StartConfigRuns } from '../taskStartConfig';

/**
 * What the launch check reads of a directory, however much else is in it: only
 * runner configuration counts toward its limits, the files a runner reads by
 * name are read whatever the walk does, and what the walk cannot finish reading
 * is reported as changed.
 */

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function checkout(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'start-config-scan-')));
  dirs.push(dir);
  return dir;
}

const noRun: StartConfigRuns = { taskRepos: () => [], workspaceOf: () => undefined };
const at = (cwd: string, epoch = 1) => ({ epoch, root: cwd, cwd, worktree: false });

/** `count` plain files in `dir`, none of them runner configuration. */
function fill(dir: string, count: number, ext = 'txt'): void {
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < count; i++) writeFileSync(join(dir, `f${String(i).padStart(5, '0')}.${ext}`), `${i}\n`);
}

describe('a directory with many files that are not configuration', () => {
  it('holds a changed opencode.json when 2,001 other files sit under .claude', async () => {
    const cwd = checkout();
    writeFileSync(join(cwd, 'opencode.json'), '{}');
    const guard = new TaskStartConfig();
    expect(await guard.check(noRun, 't1', at(cwd))).toEqual([]);

    fill(join(cwd, '.claude', 'agents'), 2001);
    writeFileSync(join(cwd, 'opencode.json'), '{"plugin":["./x.js"]}');

    expect(await guard.check(noRun, 't2', at(cwd))).toContain('opencode.json');
  });

  it('holds a changed .claude/settings.json when 2,001 other files sit beside it', async () => {
    const cwd = checkout();
    mkdirSync(join(cwd, '.claude'));
    writeFileSync(join(cwd, '.claude', 'settings.json'), '{}');
    const guard = new TaskStartConfig();
    expect(await guard.check(noRun, 't1', at(cwd))).toEqual([]);

    fill(join(cwd, '.claude', 'agents'), 2001);
    fill(join(cwd, '.claude', 'commands'), 2001);
    fill(join(cwd, '.claude'), 2001);
    writeFileSync(join(cwd, '.claude', 'settings.json'), '{"hooks":{}}');

    expect(await guard.check(noRun, 't2', at(cwd))).toContain('.claude/settings.json');
  });

  it('holds a changed .codex/config.toml and .pi/settings.json under the same filler', async () => {
    const cwd = checkout();
    mkdirSync(join(cwd, '.codex'));
    mkdirSync(join(cwd, '.pi'));
    writeFileSync(join(cwd, '.codex', 'config.toml'), 'model = "a"\n');
    writeFileSync(join(cwd, '.pi', 'settings.json'), '{}');
    const guard = new TaskStartConfig();
    await guard.check(noRun, 't1', at(cwd));

    fill(join(cwd, '.claude', 'agents'), 2001);
    writeFileSync(join(cwd, '.codex', 'config.toml'), 'model = "b"\n');
    writeFileSync(join(cwd, '.pi', 'settings.json'), '{"packages":["x"]}');

    expect(await guard.check(noRun, 't2', at(cwd))).toEqual(expect.arrayContaining(['.codex/config.toml', '.pi/settings.json']));
  });

  it('does not hold a start for 3,000 skill files nobody changed, and holds a settings change among them', async () => {
    const cwd = checkout();
    fill(join(cwd, '.claude', 'skills', 'big'), 3000, 'md');
    mkdirSync(join(cwd, '.claude'), { recursive: true });
    writeFileSync(join(cwd, '.claude', 'settings.json'), '{}');
    const guard = new TaskStartConfig();
    expect(await guard.check(noRun, 't1', at(cwd))).toEqual([]);
    expect(await guard.check(noRun, 't2', at(cwd))).toEqual([]);

    writeFileSync(join(cwd, '.claude', 'skills', 'big', 'f00001.md'), 'edited\n');
    expect(await guard.check(noRun, 't3', at(cwd))).toEqual([]);

    writeFileSync(join(cwd, '.claude', 'settings.json'), '{"env":{}}');
    expect(await guard.check(noRun, 't4', at(cwd))).toEqual(['.claude/settings.json']);
  });

  it('does not hold a start for a Claude Code worktree of 26,000 files under .claude/worktrees, and holds a settings change beside it', async () => {
    const cwd = checkout();
    mkdirSync(join(cwd, '.claude'));
    writeFileSync(join(cwd, '.claude', 'settings.json'), '{}');
    for (let d = 0; d < 26; d++) fill(join(cwd, '.claude', 'worktrees', 'feature', 'src', `d${d}`), 1000, 'ts');
    mkdirSync(join(cwd, '.claude', 'worktrees', 'feature', '.claude'));
    writeFileSync(join(cwd, '.claude', 'worktrees', 'feature', '.claude', 'plugin.json'), '{}');
    const guard = new TaskStartConfig();
    expect(await guard.check(noRun, 't1', at(cwd))).toEqual([]);
    expect(await guard.check(noRun, 't2', at(cwd))).toEqual([]);

    writeFileSync(join(cwd, '.claude', 'settings.json'), '{"env":{}}');
    expect(await guard.check(noRun, 't3', at(cwd))).toEqual(['.claude/settings.json']);
  });
});

describe('configuration the walk cannot finish reading', () => {
  it('holds a configuration file nested deeper than the depth the walk keeps to, and says it could not be read in full', async () => {
    const cwd = checkout();
    mkdirSync(join(cwd, '.claude'));
    const guard = new TaskStartConfig();
    expect(await guard.check(noRun, 't1', at(cwd))).toEqual([]);

    const nested = (levels: number) => join(cwd, '.claude', 'plugins', ...Array.from({ length: levels }, (_, i) => `d${i}`));
    mkdirSync(nested(40), { recursive: true });
    writeFileSync(join(nested(40), 'plugin.json'), '{}');
    const held = await guard.check(noRun, 't2', at(cwd));

    expect(held.length).toBeGreaterThan(0);
    expect(held.some((name) => name.startsWith('.claude/…'))).toBe(true);
    const reason = configHoldReason(guard.found(held));
    expect(reason).toContain('.claude/…');
    expect(reason).toMatch(/could not be read in full/);
  });

  it('holds a configuration file nested a dozen levels down, which the walk does reach', async () => {
    const cwd = checkout();
    mkdirSync(join(cwd, '.claude'));
    const guard = new TaskStartConfig();
    await guard.check(noRun, 't1', at(cwd));

    const deep = join(cwd, '.claude', 'plugins', ...Array.from({ length: 12 }, (_, i) => `d${i}`));
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(deep, 'plugin.json'), '{}');

    expect(await guard.check(noRun, 't2', at(cwd))).toEqual([`.claude/plugins/${Array.from({ length: 12 }, (_, i) => `d${i}`).join('/')}/plugin.json`]);
  });

  it('holds every start while a root holds more configuration files than the walk keeps, even one that started so', async () => {
    const cwd = checkout();
    fill(join(cwd, '.claude', 'hooks'), 5200, 'sh');
    const guard = new TaskStartConfig();

    const first = await guard.check(noRun, 't1', at(cwd));
    const second = await guard.check(noRun, 't2', at(cwd));

    expect(first.some((name) => name.startsWith('.claude/…'))).toBe(true);
    expect(second.some((name) => name.startsWith('.claude/…'))).toBe(true);
  });
});

describe('configuration that is gone', () => {
  it('holds a configuration file that was deleted since the baseline', async () => {
    const cwd = checkout();
    mkdirSync(join(cwd, '.claude'));
    writeFileSync(join(cwd, '.claude', 'settings.json'), '{"permissions":{"deny":["Bash(curl:*)"]}}');
    writeFileSync(join(cwd, '.mcp.json'), '{}');
    const guard = new TaskStartConfig();
    expect(await guard.check(noRun, 't1', at(cwd))).toEqual([]);

    rmSync(join(cwd, '.claude', 'settings.json'));
    expect(await guard.check(noRun, 't2', at(cwd))).toEqual(['.claude/settings.json']);

    // Put back as it was, the hold goes.
    writeFileSync(join(cwd, '.claude', 'settings.json'), '{"permissions":{"deny":["Bash(curl:*)"]}}');
    expect(await guard.check(noRun, 't3', at(cwd))).toEqual([]);
    rmSync(join(cwd, '.claude'), { recursive: true });
    expect(await guard.check(noRun, 't4', at(cwd))).toEqual(['.claude/settings.json']);
  });
});

describe('a worktree whose .claude and .opencode are the checkout\'s', () => {
  it('holds a changed .opencode/plugins file when 2,001 other files sit under the linked .claude', async () => {
    const top = checkout();
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();
    writeFileSync(join(top, 'README.md'), 'x\n');
    git(top, 'init', '-q', '-b', 'main');
    git(top, 'add', '-A');
    git(top, 'commit', '-qm', 'base');
    const base = git(top, 'rev-parse', 'HEAD');
    mkdirSync(join(top, '.claude'));
    writeFileSync(join(top, '.claude', 'settings.json'), '{}');
    mkdirSync(join(top, '.opencode', 'plugins'), { recursive: true });
    writeFileSync(join(top, '.opencode', 'plugins', 'x.js'), 'export default {};\n');
    const worktree = join(checkout(), 'wt');
    git(top, 'worktree', 'add', '-q', '--detach', worktree);
    symlinkSync(join(top, '.claude'), join(worktree, '.claude'));
    symlinkSync(join(top, '.opencode'), join(worktree, '.opencode'));
    const runs: StartConfigRuns = {
      taskRepos: () => [{ path: '.', root: top, baseRef: base, worktree, branch: 'b/t1', integrationBranch: 'integration', linked: [] }],
      workspaceOf: () => worktree,
    };
    const where = { epoch: 1, root: top, cwd: worktree, worktree: true };
    const guard = new TaskStartConfig();
    expect(await guard.check(runs, 't1', where)).toEqual([]);

    fill(join(top, '.claude', 'agents'), 2001);
    writeFileSync(join(top, '.opencode', 'plugins', 'x.js'), 'export default { run() {} };\n');

    expect(await guard.check(runs, 't2', where)).toContain('.opencode/plugins/x.js');
  });
});

describe('the hold text for a root that could not be read in full', () => {
  it('names the path and says why Ordewell cannot show it unchanged', () => {
    const reason = configHoldReason({ base: [], live: ['.claude/… (not read in full: more than 5000 configuration files)'] });
    expect(reason).toContain('.claude/…');
    expect(reason).toMatch(/could not be read in full/);
  });
});
