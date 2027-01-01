import { describe, expect, it } from 'vitest';
import * as vscode from 'vscode';
import * as path from 'path';
import { VsCodeFileSystem } from '../VsCodeFileSystem';

describe('a glob in the workspace, which VS Code itself searches', () => {
  it('is asked for as a set and as the name of a route folder, and each file is listed once', async () => {
    const asked: string[] = [];
    const root = path.resolve('/repo');
    Object.assign(vscode.workspace, {
      findFiles: async (glob: string) => {
        asked.push(glob);
        return (glob === 'app/[id]/*.ts' ? ['app/i/a.ts', 'app/d/a.ts'] : ['app/[id]/a.ts', 'app/i/a.ts']).map((file) => ({ fsPath: path.join(root, file) }));
      },
      asRelativePath: (uri: { fsPath: string }) => path.relative(root, uri.fsPath).split(path.sep).join('/'),
    });

    const result = await new VsCodeFileSystem(root).glob('app/[id]/*.ts');

    expect(asked).toEqual(['app/[[]id[]]/*.ts', 'app/[id]/*.ts']);
    expect(result.output.split('\n')).toEqual(['app/[id]/a.ts', 'app/i/a.ts', 'app/d/a.ts']);
    expect((await new VsCodeFileSystem(root).glob('app/[id]/*.ts', { headLimit: 1 })).output).toBe('app/[id]/a.ts');
  });

  it('counts a file that both readings match once when it says whether the list was cut', async () => {
    const root = path.resolve('/repo');
    Object.assign(vscode.workspace, {
      findFiles: async () => ['x/a.ts', 'x/b.ts'].map((file) => ({ fsPath: path.join(root, file) })),
      asRelativePath: (uri: { fsPath: string }) => path.relative(root, uri.fsPath).split(path.sep).join('/'),
    });

    expect((await new VsCodeFileSystem(root).glob('{[id],x}/*.ts', { headLimit: 3 })).truncated).toBe(false);
    expect((await new VsCodeFileSystem(root).glob('{[id],x}/*.ts', { headLimit: 2 })).truncated).toBe(true);
  });
});
