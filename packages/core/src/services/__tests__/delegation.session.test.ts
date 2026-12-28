import { describe, it, expect, vi } from 'vitest';
import { RUN_SETTINGS_DEFAULTS } from '../SettingsService';
import type { IAiService } from '../AiService';
import { rootMandate, type Mandate, type NodeAuthority } from '../Mandate';
import { TreeLedger } from '../TreeLedger';
import type { ChildPlacement } from '../createSession';
import { ROOT_NODE } from '../../models/TreeEvent';
import { FakeEventStore, FakeWorktreeIsolation } from '../../testing';
import { ChildDirectory } from '../ChildDirectory';
import { SlotPool } from '../SlotPool';
import { makeSession, scriptedPlanner, type PlannerTurn } from './sessionTestKit';

/**
 * Who a Session lets write a delegated task, on the routes a planner has
 * (ADR-0055 D21, ADR-0056 M2): every build offers delegation unless its kill
 * switch is set, the user's budget is what grants it, and a flat session's
 * planner is handed nothing new and refused as it always was. `offered` left
 * out is the session's own default, as a published build runs it.
 */

const signal = new AbortController().signal;
const SPEC = {
  id: 'd', order: 1, title: 'A subtree', description: 'd', type: 'delegated', goal: 'Reach it', sliceType: 'AFK', dependencies: [],
  budget: { tokens: 3_000_000 }, protectedPaths: ['tests/'],
};
const CHECK = { id: 'c', order: 2, title: 'Check it', description: 'c', type: 'ai', prompt: 'read it', readOnly: true, sliceType: 'AFK', autonomy: 'AFK', dependencies: ['d'] };

/** Where a child sits, as its parent's session seats it. */
function placementOf(): ChildPlacement {
  return {
    sessionId: 'child', stateRoot: '/repo', rootSessionId: 'root', held: () => null, isolation: new FakeWorktreeIsolation(), pool: new SlotPool(() => 4),
    directory: new ChildDirectory({ rootSessionId: () => 'root', ledger: () => Promise.resolve(null), rootTask: () => undefined, root: () => ({ goal: '', tasks: [], question: () => undefined }), saved: () => null, logLocation: (sessionId) => ({ baseDir: '/repo', sessionId }) }),
  };
}

function sessionWith(turns: PlannerTurn[], { tokens = 0, offered, child, placement }: { tokens?: number; offered?: boolean; child?: NodeAuthority; placement?: ChildPlacement } = {}) {
  const planner = scriptedPlanner(turns);
  const session = makeSession({
    ...(child ? { child } : {}),
    ...(placement ? { placement, workspaceRoot: () => '/repo/.ordewell/worktrees/run1/d', saveSession: vi.fn() } : {}),
    aiService: { reset: vi.fn(), ...planner.service } as unknown as Partial<IAiService>,
    ...(offered === undefined ? {} : { delegationOffered: offered }),
    settings: () => ({ run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off', delegationTokens: tokens } }),
    modelResolver: { modelsForRunners: vi.fn().mockResolvedValue({}) },
  });
  return { session, planner };
}

describe('a planner\'s conversation', () => {
  it('hands a flat session\'s planner nothing of delegation', async () => {
    const { session, planner } = sessionWith([async () => undefined]);
    await session.startPlanning('A goal');
    const [request] = planner.requests;
    expect(request.delegation).toBeUndefined();
    expect(request.subplanner).toBeUndefined();
    expect(Object.keys(request.plannerTools ?? {}).sort()).toEqual(['handler', 'sessionId']);
    session.destroy();
  });

  it('hands nothing either where a budget asks for it and the kill switch is set (D21)', async () => {
    const { session, planner } = sessionWith([async () => undefined], { tokens: 5_000_000, offered: false });
    await session.startPlanning('A goal');
    expect(planner.requests[0].delegation).toBeUndefined();
    expect(planner.requests[0].plannerTools?.delegates).toBeUndefined();
    session.destroy();
  });

  it('teaches it, and tells it no token count, in any build once the user sets a limit', async () => {
    const { session, planner } = sessionWith([async () => undefined], { tokens: 5_000_000 });
    await session.startPlanning('A goal');
    expect(planner.requests[0].plannerTools?.delegates).toBe(true);
    expect(planner.requests[0].delegation).toEqual({ depth: 2, grantable: ['research', 'delegate'] });
    session.destroy();
  });
});

describe('a subplanner\'s conversation (ADR-0055 D19)', () => {
  /** A child holding `delegate`, saved before its depth ran out or written by hand: only its depth tells it apart. */
  const node = (depth: number, tokens = 4_000_000): NodeAuthority => {
    const held = rootMandate({ level: 'act', autorun: true, autonomous: true, delegationTokens: tokens, runners: ['claude-code'], models: {} });
    const mandate: Mandate = { ...held, grants: held.grantable, limits: { ...held.limits, depth, wallClockMs: 3_600_000 } };
    return { depth: 1, mandate: () => mandate };
  };

  it('neither offers nor teaches delegation to a node with no depth left', async () => {
    const { session, planner } = sessionWith([async () => undefined], { child: node(0) });
    await session.startPlanning('A goal');
    expect(planner.requests[0].plannerTools?.delegates).toBeUndefined();
    expect(planner.requests[0].delegation).toBeUndefined();
    session.destroy();
  });

  it('tells a node with depth left how deep it may still go', async () => {
    const { session, planner } = sessionWith([async () => undefined], { child: node(2) });
    await session.startPlanning('A goal');
    expect(planner.requests[0].plannerTools?.delegates).toBe(true);
    expect(planner.requests[0].delegation).toEqual({ depth: 2, grantable: ['research', 'delegate'] });
    session.destroy();
  });
});

describe('a subplanner with little left (ADR-0055 D19)', () => {
  it('is offered delegation as before, and told nothing of its budget', async () => {
    const mandate = rootMandate({ level: 'act', autorun: true, autonomous: true, delegationTokens: 10_000_000, runners: ['claude-code'], models: {} });
    const ledger = await TreeLedger.open(new FakeEventStore(), { sessionId: 'root', limit: () => 10_000_000 });
    const carved = ledger.carve(ROOT_NODE, mandate, { level: 0, tokens: 1_234_567 }, { sessionId: 'child', taskId: 'd' });
    if (!carved.ok) throw new Error('refused');
    const { session, planner } = sessionWith([async () => undefined], { child: { depth: 1, mandate: () => ({ ...carved.mandate, grants: mandate.grantable }) }, placement: { ...placementOf(), budget: carved.budget } });
    await session.startPlanning('A goal');
    const [request] = planner.requests;
    expect({ tool: request.plannerTools?.delegates === true, taught: request.delegation !== undefined }).toEqual({ tool: true, taught: true });
    expect(JSON.stringify([request.subplanner, request.delegation])).not.toMatch(/1234567|10000000|oken/);
    session.destroy();
  });
});

describe('submit_plan and edit_plan', () => {
  const replies: { text: string; isError?: boolean }[] = [];
  const SUBMIT: PlannerTurn = async (tools) => { replies.push(await tools.submitPlan!({ tasks: [SPEC, CHECK] as never }, { signal })); };
  const ADD_FIRST: PlannerTurn = async (tools) => {
    await tools.submitPlan!({ tasks: [{ ...CHECK, dependencies: [], readOnly: false }] as never }, { signal });
    replies.push(await tools.editPlan!({ ops: [{ op: 'add', task: { ...SPEC, id: undefined, order: undefined } }] as never }, { signal }));
  };

  it('write a delegated task where the user\'s budget grants it', async () => {
    replies.length = 0;
    const { session } = sessionWith([SUBMIT], { tokens: 5_000_000 });
    await session.startPlanning('A goal');
    expect(replies[0].isError).toBeFalsy();
    expect(session.planTasks[0]).toMatchObject({ type: 'delegated', goal: 'Reach it', budget: { tokens: 3_000_000 } });
    session.destroy();
  });

  it('refuse one with no budget word for word as a build that did not offer delegation did, as an edit does', async () => {
    const refusals = async (offered: boolean | undefined) => {
      const texts: string[] = [];
      for (const turn of [SUBMIT, ADD_FIRST]) {
        replies.length = 0;
        const { session } = sessionWith([turn], { tokens: 0, offered });
        await session.startPlanning('A goal');
        expect(replies[0].isError).toBe(true);
        expect(session.planTasks.some((task) => task.type === 'delegated')).toBe(false);
        texts.push(replies[0].text);
        session.destroy();
      }
      return texts;
    };
    const flat = await refusals(undefined);
    for (const text of flat) expect(text).toContain('is a delegated task, and delegation is not available in this session');
    expect(flat).toEqual(await refusals(false));
  });

  it('refuse one where the kill switch is set, whatever a setting says', async () => {
    replies.length = 0;
    const { session } = sessionWith([SUBMIT], { tokens: 5_000_000, offered: false });
    await session.startPlanning('A goal');
    expect(replies[0]).toMatchObject({ isError: true, text: expect.stringContaining('delegation is not available in this session') });
    session.destroy();
  });

  it('refuse a read-only script where it could not run', async () => {
    replies.length = 0;
    const script = { id: 's', order: 2, title: 'Test it', description: 's', type: 'script', commands: [['npm', 'test']], readOnly: true, sliceType: 'AFK', dependencies: ['d'] };
    const { session } = sessionWith([async (tools) => { replies.push(await tools.submitPlan!({ tasks: [SPEC, script] as never }, { signal })); }], { tokens: 5_000_000, offered: true });
    await session.startPlanning('A goal');
    expect(replies[0]).toMatchObject({ isError: true, text: expect.stringContaining('no sandbox to seal one in') });
    session.destroy();
  });
});
