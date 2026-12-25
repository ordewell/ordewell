import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApprovalPolicy } from '../../ApprovalPolicy';
import { BaseFileSystem } from '../../BaseFileSystem';
import { decidePlannerPermission, decideReadOnlyTaskPermission } from '../../harness/plannerPermissions';
import type { DelegatedFrom, ToolOutcome } from '../../../interfaces/IFileSystem';
import type { IApproval } from '../../../interfaces/IApproval';
import { readsShared, sharedPaths } from '../sharedPaths';

/** What a child plan reads of what its workspace shares live, decided before any sandbox (ADR-0046). `sealedRuns.e2e.test.ts` has the sealed half. */
describe('the folders a child plan\'s workspace shares live', () => {
  let base: string;
  let checkout: string;
  let codeRoot: string;
  const dir = (...parts: string[]) => { mkdirSync(join(...parts), { recursive: true }); return join(...parts); };
  const link = (target: string, at: string) => symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');
  const from = (repos: string[] = ['api', 'web']): DelegatedFrom => ({ stateRoot: checkout, repos: () => ['api'], workspaceRepos: () => repos });
  const shared = (repos?: string[]) => sharedPaths(codeRoot, from(repos));

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'ordewell-shared-paths-')));
    checkout = dir(base, 'checkout');
    codeRoot = dir(checkout, '.ordewell', 'worktrees', 'run', '1-part');
    for (const at of ['api', 'web', 'docs', '.vscode']) dir(checkout, at);
    writeFileSync(join(checkout, 'docs', 'contract.md'), 'the contract\n');
    dir(codeRoot, 'api');
    for (const at of ['docs', '.vscode']) link(join(checkout, at), join(codeRoot, at));
  });

  afterEach(() => { rmSync(base, { recursive: true, force: true }); });

  it('names each folder its worktree links at its own place, and no repository of the group', () => {
    // A task of the child put a link where the worktree of a repository was.
    link(join(checkout, 'web'), join(codeRoot, 'web'));
    expect(shared()).toEqual([join(checkout, '.vscode'), join(checkout, 'docs')]);
  });

  it('names a loose folder beside a repository deeper in, and not the folder that holds both', () => {
    for (const at of ['apps/site', 'apps/notes']) dir(checkout, at);
    dir(codeRoot, 'apps', 'site');
    link(join(checkout, 'apps', 'notes'), join(codeRoot, 'apps', 'notes'));
    expect(shared(['api', 'web', 'apps/site'])).toContain(join(checkout, 'apps', 'notes'));
    expect(shared(['api', 'web', 'apps/site'])).not.toContain(join(checkout, 'apps'));
  });

  it('names nothing its worktree does not link, or links elsewhere', () => {
    dir(checkout, 'added-later');
    dir(checkout, 'moved');
    link(join(checkout, 'docs'), join(codeRoot, 'moved'));
    expect(shared()).toEqual([join(checkout, '.vscode'), join(checkout, 'docs')]);
  });

  it('leaves out a folder that is itself a link, wherever it leads', () => {
    for (const [name, target] of [['out', dir(base, 'elsewhere')], ['in', join(checkout, 'api')], ['state', join(checkout, '.ordewell')]]) {
      link(target, join(checkout, name));
      link(join(checkout, name), join(codeRoot, name));
    }
    expect(shared()).toEqual([join(checkout, '.vscode'), join(checkout, 'docs')]);
  });

  it('leaves out Ordewell\'s own folder, another Ordewell workspace and a git directory', () => {
    dir(checkout, '.git');
    dir(checkout, 'other', '.ordewell');
    for (const at of ['.git', 'other']) link(join(checkout, at), join(codeRoot, at));
    link(join(checkout, '.ordewell'), join(codeRoot, '.ordewell'));
    expect(shared()).toEqual([join(checkout, '.vscode'), join(checkout, 'docs')]);
  });

  it.each([
    ['a repository the settings leave out', 'unlisted', ['.git']],
    ['a clone below it', 'work/clone', ['.git']],
    ['a clone two folders down', 'work/owner/clone', ['.git']],
    ['a clone among its packages', 'work/node_modules/clone', ['.git']],
    ['a bare repository', 'lib.git', ['HEAD', 'objects', 'refs']],
    ['an Ordewell workspace below it', 'work/project', ['.ordewell']],
    ['one spelled in another case', 'work/project', ['.Ordewell']],
  ])('leaves out a loose folder that is or holds %s, for its uncommitted files', (_, at, entries) => {
    for (const entry of entries) dir(checkout, at, entry);
    const [top] = at.split('/');
    link(join(checkout, top), join(codeRoot, top));
    expect(shared()).toEqual([join(checkout, '.vscode'), join(checkout, 'docs')]);
  });

  it('leaves out what is in a repository around a listed one', () => {
    for (const at of ['svc/.git', 'svc/src', 'svc/web']) dir(checkout, at);
    dir(codeRoot, 'svc', 'web');
    link(join(checkout, 'svc', 'src'), join(codeRoot, 'svc', 'src'));
    expect(shared(['api', 'web', 'svc/web'])).toEqual([join(checkout, '.vscode'), join(checkout, 'docs')]);
  });

  it('leaves out a folder too large to search before every read', () => {
    for (let i = 0; i < 2000; i += 1) mkdirSync(join(checkout, 'docs', `d${i}`));
    expect(shared()).toEqual([join(checkout, '.vscode')]);
  });

  it('leaves out a repository of the group its settings name in another case, with a link put at its place', () => {
    dir(checkout, 'api', '.git');
    rmSync(join(codeRoot, 'api'), { recursive: true });
    link(join(checkout, 'api'), join(codeRoot, 'api'));
    expect(shared(['API', 'web'])).toEqual([join(checkout, '.vscode'), join(checkout, 'docs')]);
  });

  it('names nothing where the state root is one repository, or its repositories are not known', () => {
    expect(shared(['.'])).toEqual([]);
    expect(sharedPaths(codeRoot, { stateRoot: checkout, repos: () => ['api'] })).toEqual([]);
  });

  it('names no more than the sandbox can take, folders before files', () => {
    for (let i = 0; i < 80; i += 1) { dir(checkout, `f${i}`); link(join(checkout, `f${i}`), join(codeRoot, `f${i}`)); }
    expect(shared()).toHaveLength(64);
  });

  it('judges a read by where its links lead, and one that is not there by the folder that is', () => {
    const roots = [join(checkout, 'docs')];
    link(dir(base, 'elsewhere'), join(checkout, 'docs', 'leak'));
    link(join(base, 'not-there'), join(checkout, 'docs', 'dangling'));
    expect(readsShared(join(codeRoot, 'docs', 'contract.md'), roots)).toBe(true);
    expect(readsShared(join(codeRoot, 'docs', 'missing.md'), roots)).toBe(true);
    for (const at of ['leak', 'leak/missing.md', 'dangling', 'dangling/x', '../api', '../docs-private/x']) expect(readsShared(join(checkout, 'docs', at), roots), at).toBe(false);
  });

  describe('decided for a native read tool', () => {
    const nobody: IApproval = { request: async () => false };
    const read = (path: string, approval?: IApproval) => decidePlannerPermission({ kind: 'path', path, directory: false }, {}, { workspaceRoot: codeRoot, shared, ...(approval ? { approval } : {}) }).then((d) => d.decision);

    it('is allowed a subplanner by either path, with nobody asked, and nothing past it', async () => {
      const approval = { request: vi.fn(async () => false) };
      for (const root of ['docs', join(codeRoot, 'docs'), join(checkout, 'docs')]) expect(await read(join(root, 'contract.md'), approval), root).toBe('allow');
      expect(await read(join(checkout, 'docs', 'contract.md'))).toBe('allow');
      expect(approval.request).not.toHaveBeenCalled();
      link(dir(base, 'elsewhere'), join(checkout, 'docs', 'leak'));
      writeFileSync(join(base, 'elsewhere', 'secret'), 'secret');
      for (const path of ['docs/leak/secret', join(checkout, 'api'), join(checkout, '.ordewell', 'sessions')]) expect(await read(path, nobody), path).toBe('deny');
      expect(await decidePlannerPermission({ kind: 'other', note: 'write' }, {}, { workspaceRoot: codeRoot, shared })).toMatchObject({ decision: 'deny' });
    });

    it('still refuses a folder the user excluded', async () => {
      const asked = vi.fn(async () => true);
      expect(await read('docs/contract.md', new ApprovalPolicy({ preApproved: [`!${join(checkout, 'docs', '*')}`], ask: asked }))).toBe('deny');
      expect(asked).not.toHaveBeenCalled();
    });

    it('is not allowed a read confined to the worktree', () => {
      const site = { cwd: codeRoot, workspaceRoot: codeRoot, shared };
      expect(decideReadOnlyTaskPermission({ kind: 'path', path: join(checkout, 'docs', 'contract.md'), directory: false, confined: true }, site).decision).toBe('deny');
      expect(decideReadOnlyTaskPermission({ kind: 'path', path: join(checkout, 'docs', 'contract.md'), directory: false }, site).decision).toBe('allow');
    });
  });

  it('is read by Ordewell\'s own read tools by either path, and a link out of it is not', async () => {
    class Fs extends BaseFileSystem {
      getWorkspaceRoot(): string { return codeRoot; }
      protected async readFileImpl(abs: string): Promise<ToolOutcome> { return { success: true, output: abs, truncated: false }; }
      protected async globImpl(): Promise<ToolOutcome> { throw new Error('not used'); }
      protected async grepImpl(): Promise<ToolOutcome> { throw new Error('not used'); }
      protected async listDirImpl(): Promise<ToolOutcome> { throw new Error('not used'); }
      protected async execBashImpl(): Promise<ToolOutcome> { throw new Error('not used'); }
    }
    const fs = new Fs(undefined, undefined, from());
    link(dir(base, 'elsewhere'), join(checkout, 'docs', 'leak'));
    expect((await fs.readFile(join(checkout, 'docs', 'contract.md'))).success).toBe(true);
    expect((await fs.readFile('docs/contract.md')).success).toBe(true);
    expect((await fs.readFile(join(checkout, 'docs', 'leak', 'secret'))).refused).toBe(true);
    expect((await fs.readFile(join(checkout, 'api', 'a.ts'))).refused).toBe(true);
  });
});
