/**
 * The session webview-phone.mjs draws: a long chat, a task in every status, a
 * delegated task whose subplanner has a subplanner of its own, and questions
 * that wait for the person. All of it is made up here.
 *
 * `saved` is the file a daemon opens. What only live work has (a task at work,
 * a question, a tree of plans, an account's limits, a log) no file can hold,
 * so `live` is laid over the daemon's answers on their way to the page.
 */

const WORK = [
  'Read the storage layer and list every caller', 'Move the session store behind one interface', 'Write the migration for old session files, keeping a copy of each one it cannot read so that nothing is ever lost',
  'Add a retry with backoff to the uploader', 'Show the upload progress in the list', 'Cover the uploader with tests on a slow network', 'Explain the new storage format in the docs',
  'Check that a cancelled upload leaves nothing behind', 'Measure the start-up time on a cold cache', 'Remove the old store and its flags', 'Rework the import screen', 'Review the whole change with fresh eyes',
];
const RUNNERS = [['claude-code', 'opus', 'Opus'], ['codex', 'gpt-5.5', 'GPT-5.5'], ['opencode', 'kimi-k2.6', 'Kimi K2.6']];

/** Each status a row can draw, as the live run says it of a task. */
const STATUSES = [
  ['done', { status: 'completed', attempted: true }],
  ['running', { status: 'in_progress', attempted: true }],
  ['waits for an answer', { status: 'awaiting_user', awaitingReason: 'checkpoint', attempted: true }],
  ['waits for a limit', { status: 'awaiting_user', awaitingReason: 'usage-limit', attempted: true }],
  ['failed', { status: 'failed', attempted: true }],
  ['skipped', { status: 'skipped', skipReason: 'Covered by another task' }],
  ['not started', { status: 'pending' }],
];

function task(id, order, title, extra = {}) {
  const [runner, modelId, modelLabel] = RUNNERS[order % RUNNERS.length];
  return {
    id, order, title, description: title, type: 'ai', dependencies: [], subtasks: [], prompt: `${title}.\n\nKeep the change small, and say what you left out.`,
    assignedRunner: runner, assignedModel: { modelId, modelLabel }, taskMode: 'auto', autonomy: 'AFK', sliceType: 'AFK', status: 'pending', ...extra,
  };
}

/** `count`: how many tasks the main plan has, for a look at a plan of weeks. */
export function phoneSession(now = Date.now(), count = 28) {
  const at = (minutes) => new Date(now + minutes * 60_000).toISOString();
  const id = 'session-0123456789abcdef0123456789abcdef';
  const goal = 'Move the upload pipeline to the new storage layer, without losing a file';

  const tasks = Array.from({ length: count }, (_, i) => task(`t${i + 1}`, i + 1, i < WORK.length ? WORK[i] : `${WORK[i % WORK.length]} (part ${Math.floor(i / WORK.length) + 1})`, i > 6 ? { dependencies: [`t${i - 6}`] } : {}));
  tasks[10] = task('t11', 11, 'Rework the import screen', { type: 'delegated', goal: 'Rework the import screen, its tests and its docs', prompt: undefined });

  const say = (role, content, minute, extra = {}) => ({ role, content, timestamp: at(minute), ...extra });
  const conversationHistory = [say('user', goal, -300)];
  for (let i = 0; i < 24; i++) {
    conversationHistory.push(
      say('assistant', `Step ${i + 1} is in. ${WORK[i % WORK.length]}: the callers go through \`SessionStore.open()\` now.\n\n- The old path stays until the migration has run\n- One test covers a file that cannot be read\n\n| Part | State |\n| --- | --- |\n| Reader | done |\n| Writer | next |`, -290 + i * 10),
      say('user', i % 3 === 0 ? 'Good. Keep the old files where they are, and tell me before anything is deleted.' : 'Go on.', -285 + i * 10),
    );
  }
  conversationHistory.push(say('assistant', 'Two tasks wait for you: one asks before it deletes the old store, one failed on a slow network.', -20));

  const plan = {
    tasks, generatedAt: at(-300), lastUpdated: at(-20), status: 'approved', approved: true, approvedTasks: tasks.map((t) => t.id), runners: RUNNERS.map(([runner]) => runner), conversationHistory,
    decisionRecord: [
      { id: 'D1', kind: 'decision', text: 'The new store keeps the old file beside each one it converts.', why: 'A wrong conversion can then be undone.', at: 2, timestamp: at(-280) },
      { id: 'C1', kind: 'constraint', text: 'Tell me before anything is deleted', at: 2, timestamp: at(-280) },
      { id: 'R1', kind: 'rejected', text: 'Converting on first read', why: 'A phone would wait for it.', at: 2, timestamp: at(-280) },
    ],
    plannerUsage: {
      source: 'claude-code', model: 'claude-opus', lastPromptTokens: 612_000, contextWindow: 1_000_000,
      totals: { inputTokens: 4_200_000, outputTokens: 88_000, reportedCost: { usd: 14.2 } },
      byModel: [{ source: 'claude-code', model: 'claude-opus', totals: { reportedCost: { usd: 12.9 } } }, { source: 'claude-code', model: 'claude-haiku', totals: { reportedCost: { usd: 1.3 } } }],
      bySubagent: { 'explore-storage': { reportedCost: { usd: 0.8 } }, 'explore-tests': { reportedCost: { usd: 0.5 } } },
    },
  };
  const saved = {
    meta: { id, goal, runners: plan.runners, taskCount: tasks.length, status: 'approved', createdAt: at(-300), updatedAt: at(-20) },
    plan,
  };

  const usage = (attempt, runner) => ({
    attempt, runner, startedAt: at(-60 + attempt), wallTimeMs: 840_000, model: 'opus', lastPromptTokens: 96_000 + attempt * 20_000, contextWindow: 200_000,
    totals: { inputTokens: 640_000, outputTokens: 21_000, reportedCost: { usd: 1.4 * attempt } },
  });
  const liveTask = (saved_, i) => {
    const [, state] = saved_.type === 'delegated' ? STATUSES[1] : STATUSES[i % STATUSES.length];
    const attempts = state.attempted ? (i === 1 ? 3 : 1) : 0;
    return {
      ...saved_, ...state,
      ...(state.awaitingReason === 'usage-limit' ? { resumeAt: at(95) } : {}),
      ...(attempts ? { attemptUsage: Array.from({ length: attempts }, (_, n) => usage(n + 1, saved_.assignedRunner)) } : {}),
    };
  };
  const running = { starting: false, running: true, scheduled: true, resumable: false, advancesOnItsOwn: true };
  const asRun = (list, escalations = []) => ({ tasks: list, runMerge: null, handoff: null, mergeResult: null, escalations, activity: running });

  const waiting = [
    {
      id: 'checkpoint:t3:1', kind: 'checkpoint', task: { id: 't3', ref: '#3', title: WORK[2] }, attempt: 1, reason: 'Checkpoint: 14 old files cannot be read. Delete them, or keep them beside the new store?',
      options: [{ id: 'approve', label: 'Approve' }, { id: 'reject', label: 'Reject' }],
      guide: { why: 'It found files it cannot convert, and was told to ask before it deletes.', recommended: { option: 'reject', reason: 'Nothing is lost while they stay.' }, effects: { approve: 'Deletes the 14 files.', reject: 'Keeps them and goes on.' }, afterwards: { byItself: true, text: 'The run carries on by itself.' } },
    },
    { id: 'failed:t5:1', kind: 'failed', task: { id: 't5', ref: '#5', title: WORK[4] }, attempt: 1, reason: 'Task #5 failed on attempt 1.', options: [{ id: 'retry', label: 'Retry' }, { id: 'skip', label: 'Skip' }] },
    {
      id: 'checkpoint:child-fields:g3:1', kind: 'checkpoint', plan: { sessionId: 'child-fields', node: 'node-fields', titles: ['Rework the import screen', 'Rework the import form and its fields'] }, task: { id: 'g3', ref: '#3', title: 'Remove the old field and what reads it' }, attempt: 1,
      reason: 'Checkpoint: The old field is still read by two screens. Remove it there too?', options: [{ id: 'approve', label: 'Approve' }, { id: 'reject', label: 'Reject' }],
    },
  ];

  const child = (key, parent, taskId, depth, title, state) => ({ sessionId: `child-${key}`, node: `node-${key}`, parent, taskId, title, depth, state });
  const children = [
    child('import', id, 't11', 1, 'Rework the import screen', 'working'),
    { ...child('fields', 'child-import', 'c2', 2, 'Rework the import form and its fields', 'parked'), leftToPerson: ['g3'] },
  ];
  const row = (entry, below, list) => ({
    node: entry.node, sessionId: entry.sessionId, title: entry.title, depth: entry.depth, state: entry.state, status: 'in_progress', below,
    tasks: { pending: 0, running: 1, awaiting: 0, blocked: 0, completed: 1, failed: 0, skipped: 0, ...(list === undefined ? {} : { pending: list - 2 }) }, tokens: { spent: 412_000, left: 1_588_000 },
  });
  const childPlan = (entry, list) => ({
    child: entry, goal: entry.title,
    plan: { ...plan, tasks: list, decisionRecord: undefined, conversationHistory: [say('user', entry.title, -50), say('assistant', `The plan has ${list.length} tasks.`, -48)] },
    run: asRun(list.map((one, i) => (one.id === 'g3' ? { ...one, ...STATUSES[2][1], checkpoint: 'The old field is still read by two screens. Remove it there too?' } : liveTask(one, i)))), row: row(entry, entry.depth === 1 ? 1 : 0, list.length), position: { stream: 'drawn', seq: 0 },
  });
  const importTasks = [task('c1', 1, 'List what the import screen does today'), task('c2', 2, 'Rework the import form and its fields', { type: 'delegated', goal: 'Rework the form' }), task('c3', 3, 'Write its tests')];
  const fieldTasks = [task('g1', 1, 'Split the form into fields'), task('g2', 2, 'Check each field as it is typed'), task('g3', 3, 'Remove the old field and what reads it')];

  const log = (attempt) => ({
    attempt,
    events: [
      { type: 'turn_start', message: 'Move the session store behind one interface.', startedAt: at(-30) },
      ...Array.from({ length: 6 }, (_, i) => [
        { type: 'text', runId: `r${attempt}-${i}`, text: `Attempt ${attempt}, part ${i + 1}. The store has ${6 - i} callers left that read the file directly. I am moving them one at a time, with the tests after each.` },
        { type: 'tool_call', id: `c${attempt}-${i}`, name: 'Bash', args: JSON.stringify({ command: 'npx vitest run src/store' }) },
        { type: 'tool_result', id: `c${attempt}-${i}`, output: 'Test Files  4 passed (4)\n     Tests  31 passed (31)', success: true },
      ]).flat(),
    ],
  });
  const window = (slot, usedPercent, durationMinutes, resets) => ({ slot, usedPercent, durationMinutes, resetsAt: at(resets) });
  return {
    id, saved,
    live: {
      // Agents that are all signed in, where the throwaway home has none.
      tree: { from: 1, total: children.length, plans: children.map((entry) => row(entry, entry.depth === 1 ? 1 : 0)) },
      settings: { aiProvider: 'claude-code', orchestratorModel: 'opus', plannerThinkingEffort: 'high' },
      runners: [['claude-code', 'Claude Code'], ['codex', 'Codex'], ['opencode', 'OpenCode']].map(([runner, name]) => ({ id: runner, name, displayName: name, enabled: true, installed: true, usable: true, version: '1.0.0', auth: { state: 'signed-in' } })),
      modelsByRunner: Object.fromEntries(RUNNERS.map(([runner, model, label]) => [runner, [{ modelId: model, modelLabel: label, variants: [] }]])),
      tasks: tasks.map(liveTask), run: asRun(tasks.map(liveTask), waiting), children,
      childPlans: { 'child-import': childPlan(children[0], importTasks), 'child-fields': childPlan(children[1], fieldTasks) },
      attempts: (taskId) => (taskId === 't2' ? [1, 2, 3] : [1]), log,
      limits: [
        { harness: 'claude-code', label: 'Claude Code', status: 'fresh', plan: 'Max', readAt: at(-1), buckets: [{ id: 'account', windows: [window('primary', 41, 300, 95), window('secondary', 88, 7 * 24 * 60, 2880)] }, { id: 'opus', name: 'Opus', windows: [window('secondary', 62, 7 * 24 * 60, 2880)] }] },
        { harness: 'codex', label: 'Codex', status: 'fresh', plan: 'Plus', readAt: at(-1), buckets: [{ id: 'account', windows: [window('primary', 12, 300, 200), window('secondary', 35, 7 * 24 * 60, 4000)] }] },
      ],
    },
  };
}
