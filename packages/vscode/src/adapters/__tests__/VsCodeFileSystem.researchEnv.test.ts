import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { IApproval } from '@ordewell/core';
import { VsCodeFileSystem } from '../VsCodeFileSystem';

// The planner's research shell in VS Code gets what the daemon's gets
// (childEnv('research shell')): never the extension host's IPC hook, an MCP
// token or a parent run's marker. Synthetic values throughout.
describe.skipIf(process.platform === 'win32')('the research shell VS Code starts', () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-vscode-research-env-'));
    vi.stubEnv('VSCODE_IPC_HOOK_CLI', '/tmp/vscode-ipc-synthetic.sock');
    vi.stubEnv('ORDEWELL_MCP_TOKEN_0', 'Bearer parent-synthetic');
    vi.stubEnv('ORDEWELL_RUNNER', '424242');
    vi.stubEnv('ORDEWELL_RESEARCH_ENV_PROBE', 'kept');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('holds none of the host\'s own variables, and keeps the rest', async () => {
    const fsAdapter = new VsCodeFileSystem(root);
    fsAdapter.setApproval({ request: async () => true } as unknown as IApproval);

    const result = await fsAdapter.bash('echo "hook=$VSCODE_IPC_HOOK_CLI token=$ORDEWELL_MCP_TOKEN_0 marker=$ORDEWELL_RUNNER probe=$ORDEWELL_RESEARCH_ENV_PROBE"');

    expect(result.output).toContain('hook= token= marker= probe=kept');
  });

  it('reports both streams of a failing command, the errors first', async () => {
    const fsAdapter = new VsCodeFileSystem(root);
    fsAdapter.setApproval({ request: async () => true } as unknown as IApproval);

    const result = await fsAdapter.bash('echo "test adds ... FAILED"; echo "error: test failed" >&2; exit 101');

    expect(result).toMatchObject({ success: false, output: 'Command exited 101:\nerror: test failed\n[stdout]\ntest adds ... FAILED' });
  });
});
