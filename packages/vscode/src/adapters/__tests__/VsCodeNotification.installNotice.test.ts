import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { BufferedTaskOutputSource, TaskOrchestrator, createTask, type IRunner } from '@ordewell/core';
import { fakeConfig, FakeRunnerSession, FakeWorktreeIsolation } from '@ordewell/core/testing';
import { VsCodeNotification } from '../VsCodeNotification';

const dirs: string[] = [];
afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });

describe('the shared install\'s warning in VS Code (ADR-0013)', () => {
  it('shows a run started over an incomplete install as a warning message, with what to run', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-vscode-install-')));
    dirs.push(root);
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'app', dependencies: { a: '^1' } }));
    fs.writeFileSync(path.join(root, 'package-lock.json'), '{}');
    fs.mkdirSync(path.join(root, 'node_modules'));
    fs.mkdirSync(path.join(root, '.git'));
    const runner: IRunner = { spawn: vi.fn(async (opts) => new FakeRunnerSession('s1', opts.taskId)), stop: vi.fn(), stopAll: vi.fn(), activeCount: 0 };
    const orchestrator = TaskOrchestrator.compose({
      config: fakeConfig(), notifications: new VsCodeNotification(), runner, output: new BufferedTaskOutputSource(),
      isolation: new FakeWorktreeIsolation(), workspaceRoot: () => root,
    });
    orchestrator.loadPlan([createTask({ id: 't1', order: 1, title: 'Task t1', prompt: 'do t1' })]);

    await orchestrator.approveReview();
    await vi.waitFor(() => expect(runner.spawn).toHaveBeenCalledOnce());

    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
      `\`${path.join(root, 'node_modules')}\` is incomplete: 1 of 1 declared packages are missing (a). Tasks build and test against this install, so theirs will fail. Run \`npm ci\` in \`${root}\` (it uses the network) when no task is running. Ordewell does not install it for you.`,
    );
  });
});
