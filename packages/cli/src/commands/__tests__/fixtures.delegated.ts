/** A two-level delegated plan: Part A's child plan holds a delegated task of its own. */
export const GOAL = 'Build the reports module: read every ledger row, total it per account, and write one CSV per month.\nKeep the existing export format.';

export const PLAN_TASKS = [
  {
    id: 'task-reports', order: 1, title: 'Part A: reports', type: 'delegated', status: 'pending', dependencies: [], subtasks: [],
    assignedModel: { modelId: 'sonnet', modelLabel: 'Sonnet' },
    goal: GOAL, budget: { tokens: 2_000_000 }, protectedPaths: ['tests/reports', 'package.json'],
  },
  {
    id: 'task-review', order: 2, title: 'Check the reports', type: 'ai', status: 'pending', dependencies: ['task-reports'], subtasks: [],
    assignedModel: { modelId: 'sonnet', modelLabel: 'Sonnet' },
  },
];
