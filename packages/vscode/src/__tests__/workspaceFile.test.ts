import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { workspaceFileTarget } from '../workspaceFile';

let base: string;
let root: string;
let outside: string;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-workspace-file-'));
  root = path.join(base, 'repo');
  outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(root, '.ordewell', 'patches'), { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(root, '.ordewell', 'patches', 'task.patch'), 'diff\n');
  fs.writeFileSync(path.join(outside, 'id_rsa'), 'secret\n');
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

describe('a file the webview asks the editor to open', () => {
  it('opens a file kept inside the workspace', () => {
    expect(workspaceFileTarget(root, '.ordewell/patches/task.patch')).toBe(path.join(root, '.ordewell', 'patches', 'task.patch'));
  });

  it('refuses an absolute path and one that climbs out', () => {
    expect(workspaceFileTarget(root, path.join(outside, 'id_rsa'))).toBeNull();
    expect(workspaceFileTarget(root, '../outside/id_rsa')).toBeNull();
    expect(workspaceFileTarget(root, '')).toBeNull();
  });

  it('leaves a missing file to the editor to report', () => {
    expect(workspaceFileTarget(root, 'docs/missing.md')).toBe(path.join(root, 'docs', 'missing.md'));
  });

  // Creating a symlink on Windows needs a privilege CI's runners do not grant.
  it.skipIf(process.platform === 'win32')('refuses a tracked link whose target is outside the workspace', () => {
    fs.mkdirSync(path.join(root, 'docs'));
    fs.symlinkSync(path.join(outside, 'id_rsa'), path.join(root, 'docs', 'a.md'));
    expect(workspaceFileTarget(root, 'docs/a.md')).toBeNull();
  });

  it.skipIf(process.platform === 'win32')('refuses a file under a linked folder that leads outside', () => {
    fs.symlinkSync(outside, path.join(root, 'linked'));
    expect(workspaceFileTarget(root, 'linked/id_rsa')).toBeNull();
  });

  it.skipIf(process.platform === 'win32')('opens a link that stays inside the workspace', () => {
    fs.symlinkSync(path.join(root, '.ordewell', 'patches', 'task.patch'), path.join(root, 'latest.patch'));
    expect(workspaceFileTarget(root, 'latest.patch')).toBe(path.join(root, 'latest.patch'));
  });

  it.skipIf(process.platform === 'win32')('opens a workspace that is itself reached through a link', () => {
    const linkedRoot = path.join(base, 'repo-link');
    fs.symlinkSync(root, linkedRoot);
    expect(workspaceFileTarget(linkedRoot, '.ordewell/patches/task.patch')).toBe(path.join(linkedRoot, '.ordewell', 'patches', 'task.patch'));
  });
});
