import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LegacyPlanState } from '../../models/Task';
import { homeEnv, setEnv } from '../../testEnv';
import { PlannerResend } from '../PlannerResend';
import { addRunnerAccount } from '../RunnerAccounts';
import type { TurnFailure } from '../runnerExit';

describe("PlannerResend: the planner's usage-limit line", () => {
  let restore: () => void;
  beforeEach(() => { restore = setEnv(homeEnv(mkdtempSync(join(tmpdir(), 'ordewell-resend-account-')))); });
  afterEach(() => restore());

  function resend(runner: string): PlannerResend {
    const plan = { tasks: [] } as unknown as LegacyPlanState;
    return new PlannerResend({ plan: () => plan, plannerRunner: () => runner, due: () => {}, changed: () => {}, notice: () => {} });
  }
  const said = { kind: 'usage-limit', output: 'limit reached' } as unknown as TurnFailure;

  it('names an API planner by its provider', () => {
    const plan = { tasks: [] } as unknown as LegacyPlanState;
    const api = new PlannerResend({ plan: () => plan, plannerRunner: () => null, plannerName: () => 'Google Gemini', due: () => {}, changed: () => {}, notice: () => {} });
    expect(api.limited(said).text).toMatch(/^Google Gemini usage limit; it did not say when it resets\./);
  });

  it("names an account's runner as the account, not by its id", () => {
    addRunnerAccount({ runner: 'claude-code', label: 'Work' });

    expect(resend('claude-code:work').limited(said).text).toBe(
      'Claude Code · Work usage limit; it did not say when it resets. Send a message once it has reset: what waits goes with it.',
    );
    expect(resend('claude-code:work').limitedAfterChange(said).text).toBe(
      'Claude Code · Work usage limit. What the planner changed before it stays, and nothing waits to be sent again.',
    );
  });
});
