import { bindingOf, composeCompactionReminder } from '../compactionReminder';
import { describe, it, expect } from 'vitest';
import { createTask, type DiscoveredModel, type RunnerId, type TaskStatus } from '../../models/Task';
import type { PromptPartKind } from '../../models/PromptPart';
import { composeAttemptPrompt } from '../attemptKind';
import { heldOf } from '../decisionRecord';
import { taskCompletionContract, plannerToolSet, taskToolSet, toolListing, PLANNER_TOOLS, READ_ONLY_TASK_TOOLS, TASK_TOOLS, TASK_COMPLETE_TOOL, type McpTool } from '../mcp/tools';
import { buildConversationSystemPrompt, buildPlanWithResults, buildResearchToolsPrompt, CORE_PLANNER_PROMPT, plannerRules, type ConversationVariant } from '../PlanPrompts';
import { DEFAULT_PLANNER_MODES, type IsolatedExecution } from '../plannerModes';
import { PlannerConversation } from '../PlannerConversation';
import { composeContinuationPrompt, composePromptParts, type ComposeOptions } from '../promptAugment';
import { PromptBlocks, type PlanView } from '../PromptBlocks';
import { plannerToolDefinitions } from '../researchTools';
import { SEALED_RUN_AGAIN, sealedRunHeader } from '../sandbox/plannerSandbox';
import { LANDED_BLOCKER_ADVICE, RUNNING_LONG_ADVICE } from '../Supervisor';
import { PROMPT_SCENARIOS } from './fixtures/promptScenarios';
import { adviceOnce } from '../wakeAdvice';

/**
 * What Ordewell's own words cost a model, in characters, one row for each text
 * it is sent: the planner's system prompt and tools, what a later turn repeats,
 * the supervisor's advice, a runner's first message and tools, and a sealed
 * run's header. Each budget sits just above today's size, so a text that grows
 * fails here: take out as much elsewhere, or argue for it, raising its budget in
 * the same change and saying what the words buy. A change that saves lowers the
 * budget, so the saving stays.
 *
 * The inputs are fixed, so only Ordewell's words move a size. The tool lists
 * also have their own ceilings in `mcp/__tests__/toolSetSize.sent.test.ts`.
 */

const RUNNERS: RunnerId[] = ['claude-code'];
const MODELS: Partial<Record<RunnerId, DiscoveredModel[]>> = {
  'claude-code': [{ modelId: 'a-model', modelLabel: 'A model', variants: [] }],
};
const ISOLATED: IsolatedExecution = { repos: ['.'], shared: [] };

const HARNESS: ConversationVariant = { harness: true, runner: 'claude-code', isolatedExecution: ISOLATED, execution: true, autorun: false };
const DELEGATION = { tokens: 1_000_000, depth: 2, grantable: [] };
const SUBPLANNER = { protectedPaths: [], readOnly: false, runner: 'claude-code' as const, budgetTokens: 30_000_000, wallClockMs: 86_400_000 };

const conversationPrompt = (variant: ConversationVariant): string => buildConversationSystemPrompt('A goal', '', MODELS, RUNNERS, undefined, variant);

const rulesText = (below: boolean): string => plannerRules({ below, delegates: true }).map(({ content }) => content).join('');

const listing = <H>(tools: readonly McpTool<H>[]): string => JSON.stringify(toolListing(tools));

/**
 * The block a later turn sends when the plan has not changed, as `PromptBlocks`
 * sends it over `PlannerConversation`'s own view: what every such turn repeats,
 * or, with `first`, the one that says a context the fixed wording.
 */
function planTrailer({ running, tools, first = false }: { running: boolean; tools: boolean; first?: boolean }): string {
  let executing = running && !first;
  const status: TaskStatus = running ? 'in_progress' : 'pending';
  const tasks = [1, 2].map((n) => createTask({ id: `t${n}`, order: n, title: `T${n}`, prompt: 'x', status }));
  const host = {
    plan: () => ({ tasks }),
    tasks: () => tasks,
    catalog: () => ({ modes: { 'claude-code': ['build'] }, models: {}, runners: RUNNERS }),
    startWaits: () => [],
    isExecuting: () => executing,
    aiService: () => ({ plannerToolsAttached: () => tools }),
  };
  const conversation = new PlannerConversation(host as unknown as ConstructorParameters<typeof PlannerConversation>[0]);
  const view = () => (conversation as unknown as { planView(): PlanView }).planView();
  const blocks = new PromptBlocks({ catalog: () => null, plan: view, compactions: () => 0, record: () => [], seeded: () => heldOf([]), skills: () => ({ loaded: [], replayed: [], message: [], called: [] }) });
  blocks.next().heard();
  executing = running;
  if (!first) blocks.next().heard();
  return blocks.next().blocks.join('\n');
}

/** An advice as a context that holds it is sent it again. */
const adviceReference = (advice: string): string => adviceOnce([advice], new Set([advice])).digests[0];

/** One part of a first message, from the scenario in `promptScenarios` that carries it. */
function part(scenario: string, kind: PromptPartKind): string {
  const found = PROMPT_SCENARIOS.find((s) => s.name === scenario);
  const text = found && composeAttemptPrompt(found.kind, found.src).parts?.find((p) => p.kind === kind)?.text;
  if (!text) throw new Error(`the "${scenario}" scenario carries no ${kind} part`);
  return text;
}

const BRIEF_TASK = createTask({ id: 'use', order: 1, title: 'Use the parser', prompt: 'Wire the parser in.' });

function composedPart(kind: PromptPartKind, opts: ComposeOptions): string {
  const text = composePromptParts(BRIEF_TASK, [BRIEF_TASK], opts).find((p) => p.kind === kind)?.text;
  if (!text) throw new Error(`no ${kind} part was composed`);
  return text;
}

const sealedTask = (worktree: boolean) => sealedRunHeader('asked', { worktree });

const SIZES: [text: string, render: () => string, budget: number][] = [
  ['planner prompt: flat', () => conversationPrompt(HARNESS), 28_640],
  // What an attempt and a review typically spend, what six investigations need, and how a child that ran out goes on: children were given too little and ended with no report.
  // Beside it, what binds the plans below and how a pin reaches them (ADR-0057 R12); a subplanner's is measured with its budget line, as it is sent.
  ['planner prompt: delegating', () => conversationPrompt({ ...HARNESS, delegation: DELEGATION }), 31_860],
  ['planner prompt: subplanner', () => conversationPrompt({ ...HARNESS, subplanner: SUBPLANNER }), 29_050],
  ['planner prompt: subplanner that may delegate', () => conversationPrompt({ ...HARNESS, subplanner: SUBPLANNER, delegation: DELEGATION }), 32_260],
  // Loaded only by a planner that writes a delegated task (ADR-0024).
  ['planner rules: delegation, on demand', () => rulesText(false), 3_310],
  ['planner rules: delegation, on demand, for a subplanner', () => rulesText(true), 2_550],
  ['planner prompt: API, with its research tools', () => `${conversationPrompt({ isolatedExecution: ISOLATED, execution: true, autorun: false })}\n\n${buildResearchToolsPrompt()}`, 29_020],
  ['planner prompt: one-shot core', () => CORE_PLANNER_PROMPT, 9_050],
  ['planner prompt: one-shot, submit_plan', () => buildPlanWithResults('A goal', '', '', MODELS, RUNNERS, undefined, { ...DEFAULT_PLANNER_MODES, isolatedExecution: ISOLATED }, true), 12_000],

  ['planner tools: flat', () => listing(PLANNER_TOOLS), 23_250],
  ['planner tools: delegating', () => listing(plannerToolSet({ delegates: true })), 26_610],
  ['planner tools: subplanner', () => listing(plannerToolSet({ subplanner: true })), 30_670],
  ['planner tools: subplanner that may delegate', () => listing(plannerToolSet({ delegates: true, subplanner: true })), 32_100],
  ['planner tools: with the research agent', () => listing(plannerToolSet({ research: true })), 24_280],
  ['planner tools: API', () => JSON.stringify(plannerToolDefinitions(true)), 22_080],
  ['planner tools: API, with a board', () => JSON.stringify(plannerToolDefinitions(true, true)), 23_250],

  ['turn trailer: plan unchanged, idle', () => planTrailer({ running: false, tools: true }), 160],
  ['turn trailer: plan unchanged, running', () => planTrailer({ running: true, tools: true }), 240],
  ['turn trailer: plan unchanged, running, API', () => planTrailer({ running: true, tools: false }), 240],
  ['turn trailer: first of a context, running', () => planTrailer({ running: true, tools: true, first: true }), 600],
  ['turn trailer: first of a context, running, API', () => planTrailer({ running: true, tools: false, first: true }), 610],

  ['supervisor advice: running long', () => RUNNING_LONG_ADVICE, 370],
  ['supervisor advice: landed blocker', () => LANDED_BLOCKER_ADVICE, 530],
  ['supervisor advice: running long, held by the context', () => adviceReference(RUNNING_LONG_ADVICE), 80],
  ['supervisor advice: landed blocker, held by the context', () => adviceReference(LANDED_BLOCKER_ADVICE), 80],

  ['task message: unattended', () => part('change, beside and retried', 'unattended'), 640],
  ['task message: unattended at Act', () => composedPart('unattended', { actsForUser: true }), 1_210],
  ['task message: since your last round', () => part('loop check, next round', 'sinceLastRound'), 490],
  ['task message: prior task outputs', () => part('change, beside and retried', 'priorOutputs'), 320],
  ['task message: previous attempt', () => part('ops', 'previousAttempt'), 310],
  ['task message: work carried over', () => part('carried over', 'carriedOver'), 280],
  ['task message: task skills', () => part('change, beside and retried', 'skills'), 140],
  ['task message: read-only', () => part('read-only', 'readOnly'), 310],
  ['task message: installs, worktree', () => composedPart('installs', { installs: { in: 'worktree', checkouts: ['/repo'], links: ['node_modules'] } }), 1_090],
  ['task message: installs, checkout', () => composedPart('installs', { installs: { in: 'checkout', installs: ['node_modules'] } }), 660],
  ['task message: repositories only read', () => composedPart('snapshots', { snapshots: ['web'] }), 110],
  // Its merge command names four options, so that it works whatever the user's git settings say of their own branch (ADR-0013).
  ['task message: work landing beside', () => part('change, beside and retried', 'landingBeside'), 1_690],
  ['task message: retry note', () => part('change, beside and retried', 'retryNote'), 300],
  ['task message: checkpoints', () => part('attended change', 'checkpoint'), 700],
  ['task message: loop check', () => part('loop check, next round', 'loopCheck'), 810],
  ['task message: completion contract', () => taskCompletionContract({}), 2_060],
  ['task message: completion contract, commits', () => taskCompletionContract({ commits: true }), 2_450],
  ['task message: compaction nudge', () => composeCompactionReminder(bindingOf(BRIEF_TASK, { job: { kind: 'brief' }, brief: BRIEF_TASK.prompt ?? '', lands: true, situation: [], rules: '', skills: [], priorTasks: [], pinned: false }), [], { withRules: false }), 480],
  ['task message: continue reminder', () => composeContinuationPrompt(BRIEF_TASK, 'Go on.'), 180],

  // `read`'s `whole` (ADR-0047), 86 characters and each budget with `read` raised by exactly that: `read` leaves out what the first message carried, and a runner that no longer holds it needs a way to ask.
  ['task tools: change task', () => listing(TASK_TOOLS), 8_306],
  ['task tools: read-only task', () => listing(READ_ONLY_TASK_TOOLS), 10_066],
  ['task tools: change task on a board', () => listing(taskToolSet({ board: true })), 9_196],
  ['task tools: read-only task on a board', () => listing(taskToolSet({ readOnly: true, board: true })), 10_956],
  ['task tools: task_complete alone', () => listing(TASK_TOOLS.filter((t) => t.name === TASK_COMPLETE_TOOL)), 4_580],

  ['sealed header: planner, as asked', () => sealedRunHeader('asked'), 250],
  ['sealed header: planner, instead of a refusal', () => sealedRunHeader('refused'), 270],
  ['sealed header: every later run of a context', () => SEALED_RUN_AGAIN, 30],
  ['sealed header: task, first run in its worktree', () => sealedTask(true), 470],
  ['sealed header: task without a worktree', () => sealedTask(false), 350],
];

describe('the size of what Ordewell sends a model', () => {
  it.each(SIZES)('keeps "%s" within its budget', (text, render, budget) => {
    const size = render().length;
    expect(size, `"${text}" is ${size} characters, over its budget of ${budget}`).toBeLessThanOrEqual(budget);
  });
});
