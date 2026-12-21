import { describe, it, expect, vi } from 'vitest';
import { RUN_SETTINGS_DEFAULTS } from '../SettingsService';
import type { ConversationRequest, IAiService } from '../AiService';
import { buildConversationSystemPrompt } from '../PlanPrompts';
import { listsPost, plannerToolDefinitions } from '../researchTools';
import { makeSession, scriptedPlanner, type PlannerTurn } from './sessionTestKit';

/**
 * ADR-0055 D21: delegation is offered in every build now, so a flat session
 * (no budget, the default) is held to the one a build without delegation ran,
 * the kill switch's: the planner's request, and the prompt and tools every
 * planner builds from it alone, the same by a byte, and each tool call
 * answered and landed the same, a delegated task's refusal included.
 */

const signal = new AbortController().signal;
const A = { id: 'a', order: 1, title: 'Write it', description: 'a', type: 'ai', prompt: 'write it', sliceType: 'AFK', autonomy: 'AFK', dependencies: [] };
const B = { id: 'b', order: 2, title: 'Test it', description: 'b', type: 'script', commands: [['npm', 'test']], sliceType: 'AFK', dependencies: ['a'] };
const DELEGATED = {
  id: 'd', order: 3, title: 'A subtree', description: 'd', type: 'delegated', goal: 'Reach it', sliceType: 'AFK', dependencies: [],
  budget: { tokens: 1_000_000 }, protectedPaths: ['tests/'],
};

/** Everything a planner tool answered, in order. */
type Replies = { text: string; isError?: boolean }[];

function flatTurn(replies: Replies): PlannerTurn {
  return async (tools) => {
    replies.push(await tools.submitPlan!({ tasks: [A, B, DELEGATED] as never }, { signal }));
    replies.push(await tools.submitPlan!({ tasks: [A, B] as never }, { signal }));
    replies.push(await tools.editPlan!({ ops: [{ op: 'add', task: { ...DELEGATED, id: undefined, order: undefined } }] as never }, { signal }));
    replies.push(await tools.editPlan!({ ops: [{ op: 'update', taskId: 'b', changes: { title: 'Test it all' } }] as never }, { signal }));
    replies.push(await tools.editPlan!({ ops: [{ op: 'update', taskId: 'a', changes: { type: 'delegated', goal: 'Reach it', budget: { tokens: 5 } } }] as never }, { signal }));
  };
}

async function flatSession(offered: boolean | undefined, tokens = 0) {
  const replies: Replies = [];
  const planner = scriptedPlanner([flatTurn(replies)]);
  const session = makeSession({
    aiService: { reset: vi.fn(), ...planner.service } as unknown as Partial<IAiService>,
    ...(offered === undefined ? {} : { delegationOffered: offered }),
    settings: () => ({ run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off', delegationTokens: tokens } }),
    modelResolver: { modelsForRunners: vi.fn().mockResolvedValue({}) },
    sessionId: 'flat',
  });
  await session.startPlanning('A goal');
  const [request] = planner.requests;
  const tasks = session.planTasks.map(({ title, type, status, dependencies }) => ({ title, type, status, dependencies }));
  session.destroy();
  return { request, replies, tasks };
}

/** What a request carries that a planner reads as data: its callbacks are the session's own, and identical in kind. */
const asData = (request: ConversationRequest): string => JSON.stringify(request, (_key, value: unknown) => (typeof value === 'function' ? '[function]' : value));

/** The prompt and tool list a planner builds from the request, as a harness planner builds them (it alone is told `delegation`). */
function promptAndTools(request: ConversationRequest): { prompt: string; tools: string } {
  const prompt = buildConversationSystemPrompt(request.goal, '', request.modelsByRunner, request.runners, request.runnerModes, {
    isolatedExecution: request.isolatedExecution, skills: request.skills, execution: request.plannerTools !== undefined, autorun: request.autorun,
    harness: true, ...(request.delegation ? { delegation: request.delegation } : {}), ...(request.subplanner ? { subplanner: request.subplanner } : {}),
  });
  return { prompt, tools: JSON.stringify(plannerToolDefinitions(request.plannerTools !== undefined, listsPost(request.plannerTools))) };
}

describe('a flat session where delegation is offered', () => {
  it('hands its planner the request, prompt and tools a build without delegation did, byte for byte', async () => {
    const offered = await flatSession(undefined);
    const killed = await flatSession(false);
    expect(asData(offered.request)).toBe(asData(killed.request));
    expect(promptAndTools(offered.request)).toEqual(promptAndTools(killed.request));
  });

  it('answers each planner tool call, and lands each plan, as that build did', async () => {
    const offered = await flatSession(undefined);
    const killed = await flatSession(false);
    expect(offered.replies).toEqual(killed.replies);
    expect(offered.tasks).toEqual(killed.tasks);
    expect(offered.replies.map((reply) => reply.isError === true)).toEqual([true, false, true, false, true]);
    expect(offered.tasks.map(({ title, type }) => [title, type])).toEqual([['Write it', 'ai'], ['Test it all', 'script']]);
  });

  it('is told of delegation once the user sets a budget, so the comparison above can see a difference', async () => {
    const flat = await flatSession(undefined);
    const delegating = await flatSession(undefined, 5_000_000);
    expect(asData(delegating.request)).not.toBe(asData(flat.request));
    expect(promptAndTools(delegating.request).prompt).not.toBe(promptAndTools(flat.request).prompt);
  });
});
