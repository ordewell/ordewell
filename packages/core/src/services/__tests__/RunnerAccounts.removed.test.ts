import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { homeEnv, setEnv } from '../../testEnv';
import { RunnerRegistry } from '../../plugins/RunnerRegistry';
import { RunnerInstallation } from '../RunnerInstallation';
import { StructuredRunner } from '../StructuredRunner';
import { addRunnerAccount, removeRunnerAccount } from '../RunnerAccounts';

let restore: () => void;

beforeEach(() => {
  restore = setEnv(homeEnv(mkdtempSync(join(tmpdir(), 'ordewell-removed-account-'))));
  addRunnerAccount({ runner: 'claude-code', label: 'Work' });
  removeRunnerAccount('claude-code:work');
});
afterEach(() => restore());

/** A plan still names an account this machine has since removed (ADR-0082 A6). */
describe('a task or planner on a removed account', () => {
  const said = 'No account "work" for Claude Code on this machine.';

  it('is refused at spawn with the account named', async () => {
    const spawned = new StructuredRunner().spawn({ runner: 'claude-code:work', taskId: 'task-1', registry: new RunnerRegistry() } as never);
    await expect(spawned).rejects.toThrow(said);
  });

  it('reads as unusable, for the same reason, as a runner and as a planner', async () => {
    const installation = new RunnerInstallation(new RunnerRegistry(), async () => ({ stdout: '1.0.0' }) as never);
    expect((await installation.runnerUsability('claude-code:work')).reason).toBe(said);
    expect((await installation.plannerUsability('claude-code:work')).reason).toBe(said);
  });

  it('keeps the plain message for a runner id that is no account', async () => {
    const installation = new RunnerInstallation(new RunnerRegistry(), async () => ({ stdout: '1.0.0' }) as never);
    expect((await installation.runnerUsability('acme')).reason).toBe('No runner manifest is registered for "acme".');
  });
});
