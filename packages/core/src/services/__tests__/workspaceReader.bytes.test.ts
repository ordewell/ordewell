import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { IsolationRun } from '../../interfaces/IWorktreeIsolation';
import type { LegacyPlanState } from '../../models/Task';
import { createTask } from '../../models/Task';
import { saveSession } from '../../utils/sessionStore';
import { createWorktreeIsolation } from '../GitWorktreeIsolation';
import { createWorkspaceReader, DEFAULT_MAX_PREVIEW_BYTES } from '../workspaceReader';

/**
 * A file's bytes for a preview (ADR-0064 R5): the same confinement as its
 * text, its own cap, and bytes no text decoding has touched. Expected bytes are
 * what the test wrote, never the reader's own encoding.
 */

const hasGit = (() => { try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX']) delete env[key];
  return env;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: cleanEnv(), encoding: 'utf8' });
}

function write(root: string, files: Record<string, string | Buffer>): void {
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  }
}

// Every byte value, and a NUL and an invalid UTF-8 run: what a text decode would mangle.
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0xc3, 0x28, ...Array.from({ length: 256 }, (_, i) => i)]);

const reader = createWorkspaceReader({ config: { workspaceRepos: [] } });

describe.skipIf(!hasGit)('workspace reader bytes (ADR-0064 R5)', () => {
  let tmp: string;
  let workspace: string;

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-bytes-')));
    workspace = path.join(tmp, 'ws');
    fs.mkdirSync(workspace, { recursive: true });
    git(workspace, 'init', '-q', '-b', 'main');
    git(workspace, 'config', 'user.name', 'Test');
    git(workspace, 'config', 'user.email', 'test@example.com');
    git(workspace, 'config', 'commit.gpgsign', 'false');
    write(workspace, { 'img/logo.png': PNG, 'docs/a.md': '# A\n', 'clip.MOV': Buffer.from([0, 0, 0, 0x14]), 'data.bin': Buffer.from([1, 2]) });
    git(workspace, 'add', '-A');
    git(workspace, 'commit', '-q', '-m', 'initial');
    fs.writeFileSync(path.join(tmp, 'secret.png'), PNG);
  });

  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('reads a binary file on disk byte for byte, typed by its extension', async () => {
    const read = await reader.bytes({ workspace }, 'img/logo.png');
    expect(read).toMatchObject({ path: 'img/logo.png', kind: 'bytes', contentType: 'image/png', size: PNG.length, at: { scope: 'checkout', source: 'disk' } });
    expect(read.kind === 'bytes' && Buffer.from(read.base64, 'base64').equals(PNG)).toBe(true);
  });

  it('reads a text file as bytes too, and types a name it does not know as plain bytes', async () => {
    const md = await reader.bytes({ workspace }, 'docs/a.md');
    expect(md).toMatchObject({ kind: 'bytes', contentType: 'text/markdown', size: 4 });
    expect(md.kind === 'bytes' && Buffer.from(md.base64, 'base64').toString('utf8')).toBe('# A\n');
    expect(await reader.bytes({ workspace }, 'clip.MOV')).toMatchObject({ kind: 'bytes', contentType: 'video/quicktime' });
    expect(await reader.bytes({ workspace }, 'data.bin')).toMatchObject({ kind: 'bytes', contentType: 'application/octet-stream' });
  });

  it.each([
    ['../secret.png'],
    ['img/../../secret.png'],
    [''],
    ['.git/config'],
    ['.git/HEAD'],
    ['.ordewell/sessions/s1.json'],
  ])('refuses %j as content refuses it', async (file) => {
    write(workspace, { '.ordewell/sessions/s1.json': '{}' });
    await expect(reader.bytes({ workspace }, file)).rejects.toMatchObject({ code: 'path_refused' });
  });

  it('refuses an absolute path, even one inside the workspace', async () => {
    await expect(reader.bytes({ workspace }, path.join(workspace, 'img/logo.png'))).rejects.toMatchObject({ code: 'path_refused' });
  });

  it('refuses a symlink that leads out of the scope, and follows one that stays in it', async () => {
    fs.symlinkSync(path.join(tmp, 'secret.png'), path.join(workspace, 'img/out.png'));
    fs.symlinkSync('logo.png', path.join(workspace, 'img/alias.png'));
    await expect(reader.bytes({ workspace }, 'img/out.png')).rejects.toMatchObject({ code: 'path_refused' });
    expect(await reader.bytes({ workspace }, 'img/alias.png')).toMatchObject({ kind: 'bytes', size: PNG.length });
  });

  it('hashes the bytes as a text read does, and answers unchanged without them while the file still has that hash', async () => {
    const md = await reader.bytes({ workspace }, 'docs/a.md');
    const text = await reader.content({ workspace }, 'docs/a.md');
    const hash = md.kind === 'bytes' ? md.hash : undefined;
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(text.kind === 'text' && text.hash).toBe(hash);
    expect(await reader.bytes({ workspace }, 'docs/a.md', hash)).toEqual({ at: expect.anything(), path: 'docs/a.md', kind: 'unchanged', hash, size: 4 });
    write(workspace, { 'docs/a.md': '# B\n' });
    const changed = await reader.bytes({ workspace }, 'docs/a.md', hash);
    expect(changed).toMatchObject({ kind: 'bytes', size: 4 });
    expect(changed.kind === 'bytes' && changed.hash).not.toBe(hash);
  });

  it('answers a missing file or a folder as not found', async () => {
    await expect(reader.bytes({ workspace }, 'img/none.png')).rejects.toMatchObject({ code: 'path_not_found' });
    await expect(reader.bytes({ workspace }, 'img')).rejects.toMatchObject({ code: 'path_not_found' });
  });

  it('answers a file over its own cap as too large, apart from the text cap', async () => {
    expect(DEFAULT_MAX_PREVIEW_BYTES).toBe(50 * 1024 * 1024);
    const small = createWorkspaceReader({ config: { workspaceRepos: [] }, maxFileBytes: 4, maxPreviewBytes: PNG.length });
    expect(await small.bytes({ workspace }, 'img/logo.png')).toMatchObject({ kind: 'bytes', size: PNG.length });
    expect(await small.content({ workspace }, 'img/logo.png')).toMatchObject({ kind: 'too-large', limit: 4 });
    write(workspace, { 'img/big.png': Buffer.concat([PNG, Buffer.from([0])]) });
    const big = await small.bytes({ workspace }, 'img/big.png');
    expect(big).toEqual({ at: expect.anything(), path: 'img/big.png', kind: 'too-large', size: PNG.length + 1, limit: PNG.length });
  });
});

describe.skipIf(!hasGit)('workspace reader bytes from a commit scope (ADR-0064 R2)', () => {
  let tmp: string;
  let workspace: string;
  let run: IsolationRun;
  const session = 'sess-bytes';
  const isolation = createWorktreeIsolation({
    config: { worktreeIsolation: true, worktreeSetupCommand: undefined, workspaceRepos: [], worktreeLinks: [] },
    resolvePath: async () => process.env.PATH ?? '',
  });
  const task = createTask({ id: 't1', order: 1, title: 'Add the logo', prompt: 'x' });
  const at = { workspace: '', scope: 'integration' as const, sessionId: session };

  beforeAll(async () => {
    if (!hasGit) return;
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-bytes-run-')));
    workspace = path.join(tmp, 'ws');
    at.workspace = workspace;
    fs.mkdirSync(workspace, { recursive: true });
    git(workspace, 'init', '-q', '-b', 'main');
    git(workspace, 'config', 'user.name', 'Test');
    git(workspace, 'config', 'user.email', 'test@example.com');
    git(workspace, 'config', 'commit.gpgsign', 'false');
    write(workspace, { 'README.md': '# Run\n' });
    git(workspace, 'add', '-A');
    git(workspace, 'commit', '-q', '-m', 'initial');
    run = await isolation.startRun(workspace);
    const one = await isolation.prepare(task, run);
    write(one.cwd, { 'img/logo.png': PNG });
    // Git on Windows checks a link in as a file holding its target, unless it is set up for links.
    if (process.platform !== 'win32') fs.symlinkSync('../README.md', path.join(one.cwd, 'img/link.png'));
    expect(await isolation.integrate(task, run)).toBe('merged');
    saveSession({ tasks: [task], runners: ['claude-code'], status: 'approved', isolation: { run, resolvers: {} } } as unknown as LegacyPlanState, 'goal', workspace, session);
  });

  afterAll(() => { if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); });

  it('reads a blob byte for byte from git objects, not the disk', async () => {
    const read = await reader.bytes(at, 'img/logo.png');
    expect(read).toMatchObject({ kind: 'bytes', contentType: 'image/png', size: PNG.length, at: { scope: 'integration', source: 'commit' } });
    expect(read.kind === 'bytes' && Buffer.from(read.base64, 'base64').equals(PNG)).toBe(true);
    expect(fs.existsSync(path.join(workspace, 'img/logo.png'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('follows a link in a commit to the commit\'s own file', async () => {
    expect(await reader.bytes(at, 'img/link.png')).toMatchObject({ kind: 'bytes', base64: Buffer.from('# Run\n').toString('base64'), link: { to: 'file', path: 'README.md' } });
  });

  it('refuses traversal and caps a blob', async () => {
    await expect(reader.bytes(at, '../README.md')).rejects.toMatchObject({ code: 'path_refused' });
    await expect(reader.bytes(at, '.git/config')).rejects.toMatchObject({ code: 'path_refused' });
    await expect(reader.bytes(at, 'img/none.png')).rejects.toMatchObject({ code: 'path_not_found' });
    const small = createWorkspaceReader({ config: { workspaceRepos: [] }, maxPreviewBytes: 8 });
    expect(await small.bytes(at, 'img/logo.png')).toMatchObject({ kind: 'too-large', size: PNG.length, limit: 8 });
  });
});
