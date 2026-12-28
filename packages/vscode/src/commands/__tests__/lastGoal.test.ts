import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createTask, saveSession } from '@ordewell/core';
import type { VsCodeConfig } from '../../adapters/VsCodeConfig';
import { __setWorkspaceFolders } from '../../test/vscode.mock';
import { lastGoalReader } from '../lastGoal';

const config = { worktreeIsolation: true, workspaceRepos: [] } as unknown as VsCodeConfig;
const at = '2026-01-01T00:00:00Z';

let workspace: string;
beforeEach(() => { workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-vscode-last-')); });
afterEach(() => {
  __setWorkspaceFolders([]);
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('the last session VS Code reads for its empty screen', () => {
  it('is the open folder\'s, past a damaged file', async () => {
    __setWorkspaceFolders([workspace]);
    expect(await lastGoalReader(config)()).toBeNull();

    const task = createTask({ id: 't1', order: 1, title: 'Parse', assignedRunner: 'claude-code', status: 'completed' });
    saveSession({ tasks: [task], generatedAt: at, lastUpdated: at, status: 'completed', runners: ['claude-code'] }, 'Parse JSON', workspace, 'session-aaaaaaaa');
    fs.writeFileSync(path.join(workspace, '.ordewell', 'sessions', 'broken.json'), '{ "meta": ');

    expect(await lastGoalReader(config)()).toMatchObject({ sessionId: 'session-aaaaaaaa', goal: 'Parse JSON', done: 1, total: 1 });
  });

  it('is none with no folder open', async () => {
    __setWorkspaceFolders([]);
    expect(await lastGoalReader(config)()).toBeNull();
  });
});
