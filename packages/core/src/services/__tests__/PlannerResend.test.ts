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

  it("names an account's runner as the account, not by its id", () => {
    addRunnerAccount({ runner: 'claude-code', label: 'Work' });

    expect(resend('claude-code:work').limited(said).text).toBe(
      'Claude Code · Work usage limit; it did not say when it resets. Send a message once it has reset: what waits goes with it.',
    );
    expect(resend('claude-code:work').limitedAfterChange(said).text).toBe(
      'Claude Code · Work usage limit. What the planner changed before it stays, and nothing waits to be sent again.',
    );
  });

  it('names the model when the limit is that model\'s, and lets a planner moved to another model go (#402)', () => {
    let model = 'opencode/a';
    const plan = { tasks: [] } as unknown as LegacyPlanState;
    const waits = new PlannerResend({ plan: () => plan, plannerRunner: () => 'opencode', plannerModel: () => model, due: () => {}, changed: () => {}, notice: () => {} });
    const at = new Date(Date.now() + 3_600_000).toISOString();

    const limit = waits.limited({ message: 'reached', usageLimit: { model: 'opencode/a', resetsAt: at } });
    expect(limit.text).toMatch(/^opencode\/a on OpenCode usage limit, resets /);
    expect(plan.plannerResend).toMatchObject({ runner: 'opencode', model: 'opencode/a' });
    expect(waits.arrived()).toBe(false);
    model = 'opencode/b';
    expect(waits.arrived()).toBe(true);
    expect(plan.plannerResend).toBeUndefined();
  });
});
