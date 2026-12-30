import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiClient } from '../../apiClient';
import { flag, flags, workspaceOf } from '../../utils/args';
import { saveLastSession } from '../../utils/session';
import { handleRun } from '../run';
import { handleStop } from '../stop';

describe('an option that takes a value and is given none', () => {
  let workspace: string;
  let said: string;

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), 'ordewell-no-value-'));
    saveLastSession('session-last', 'The last goal', ['claude-code'], workspace);
    said = '';
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation((...words) => { said += words.join(' ') + '\n'; });
    vi.spyOn(process, 'exit').mockImplementation((code?: string | number | null) => { throw new Error('exit:' + code); });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  const commands = [['stop', handleStop], ['run', handleRun]] as const;
  const missing = [['--session-id', ''], ['--session-id='], ['--session-id']];

  it.each(commands.flatMap(([name, handle]) => missing.map((args) => [name, args, handle] as const)))(
    '%s %j leaves the last session alone', async (_name, args, handle) => {
      const api = {
        getSession: vi.fn(async () => { throw new Error('not expected'); }),
        executePlan: vi.fn(),
        stopExecution: vi.fn(async () => ({})),
      };

      const error = await handle(['--workspace', workspace, ...args], api as unknown as ApiClient).then(() => undefined, (err: Error) => err);

      expect(api.stopExecution).not.toHaveBeenCalled();
      expect(api.getSession).not.toHaveBeenCalled();
      expect(said + (error?.message ?? '')).toContain('Missing value for --session-id');
    },
  );

  it('does not read the next option as the value', () => {
    expect(() => workspaceOf(['--workspace', '--json'])).toThrow('Missing value for --workspace');
    expect(() => flags(['--runner', 'codex', '--runner', '--yes'], '--runner')).toThrow('Missing value for --runner');
  });

  it('still takes a value that starts with -- after an equals sign', () => {
    expect(workspaceOf(['--workspace=--json'])).toBe(resolve('--json'));
  });

  it.each(['--description', '--reason'])('lets %s be empty on purpose, but not missing', (name) => {
    expect(flag([name, ''], name)).toBe('');
    expect(flag([`${name}=`], name)).toBe('');
    expect(() => flag([name], name)).toThrow(`Missing value for ${name}`);
  });
});
