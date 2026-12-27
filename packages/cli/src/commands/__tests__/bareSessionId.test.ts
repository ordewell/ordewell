import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiClient } from '../../apiClient';
import { saveLastSession } from '../../utils/session';
import { handleRun } from '../run';
import { handleStop } from '../stop';

describe('run and stop given a session id as a bare word', () => {
  let workspace: string;
  let said: string;

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), 'ordewell-bare-id-'));
    saveLastSession('session-last', 'The last goal', ['claude-code'], workspace);
    said = '';
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation((...words) => { said += words.join(' ') + '\n'; });
    vi.spyOn(process, 'exit').mockImplementation((code?: string | number | null) => { throw new Error('exit:' + code); });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it.each([
    ['run', handleRun],
    ['stop', handleStop],
  ])('%s refuses it and leaves the last session alone', async (command, handle) => {
    const api = { getSession: vi.fn(async () => { throw new Error('not expected'); }), executePlan: vi.fn(), stopExecution: vi.fn(async () => ({})) };

    await expect(handle(['84ac2257', '--workspace', workspace], api as unknown as ApiClient)).rejects.toThrow('exit:1');

    expect(api.getSession).not.toHaveBeenCalled();
    expect(api.executePlan).not.toHaveBeenCalled();
    expect(api.stopExecution).not.toHaveBeenCalled();
    expect(said).toContain('Usage: ordewell ' + command);
    expect(said).toContain('--session-id 84ac2257');
  });
});
