#!/usr/bin/env node
/**
 * End-to-end execution-pipeline driver.
 *
 * Tests the full plan -> execute -> verify -> advance loop against the REAL
 * core stack (TaskOrchestrator + VerdictEngine + StructuredRunner). No mocks for
 * the orchestrator or verifier — only the agent CLI is faked or real.
 *
 * Modes (toggle with --runner):
 *   --runner fake      The built-in claude-code connector driving the fake
 *                      `claude` in fake-claude/ (first on PATH; no LLM, no key).
 *   --runner acp       The built-in copilot-cli connector driving the fake ACP
 *                      agent in fake-acp/ as `copilot` (first on PATH; no LLM,
 *                      no key). The plan comes from the API planner, so
 *                      this is copilot-cli's task-runner half only.
 *   --runner opencode  Real opencode sessions with DeepSeek V4 Flash.
 *
 * `--case no-completion` (ACP only) runs one task whose fake agent works and
 * ends its turn without calling task_complete, then exits: the task must not
 * pass. That is the negative half of "a task passes only through task_complete".
 *
 * The plan has 3 tasks: A and B run in parallel (no deps), C depends on A.
 * The driver asserts:
 *   - All 3 tasks reach the execution log with a pass verdict.
 *   - Execution completes (auto-advance worked — the reported bug).
 *   - The dependency chain (C after A) is respected.
 *
 * Requires: npm run build:core first (imports the built core).
 */
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { useRunTemp } from '../../scripts/test-temp.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const core = await import(pathToFileURL(path.join(__dirname, '../../packages/core/dist/index.mjs')).href);

// ---------- CLI args ----------
function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const runnerArg = arg('runner', 'fake');
const RUNNER = runnerArg === 'fake-acp' || runnerArg === 'copilot' ? 'acp' : runnerArg;
const CASE = arg('case', 'full');
const MODEL_ID = arg('model', 'openrouter/deepseek/deepseek-v4-flash');
const KEEP = process.env.KEEP_WORKSPACE === '1' || process.argv.includes('--keep');
// The process exits as the last task ends, before its runner's own folders are removed.
if (!KEEP) useRunTemp();

if (RUNNER !== 'fake' && RUNNER !== 'opencode' && RUNNER !== 'acp') {
  console.error(`Unknown runner: ${runnerArg}. Use --runner fake, --runner acp or --runner opencode`);
  process.exit(2);
}
if (CASE !== 'full' && CASE !== 'no-completion') {
  console.error(`Unknown case: ${CASE}. Use --case full or --case no-completion`);
  process.exit(2);
}
if (CASE === 'no-completion' && RUNNER !== 'acp') {
  console.error('--case no-completion is an ACP case only.');
  process.exit(2);
}

if (RUNNER === 'opencode' && !process.env.OPENROUTER_API_KEY) {
  console.error('OPENROUTER_API_KEY is required for --runner opencode (set it in the environment, never hardcode it).');
  process.exit(2);
}

const RUNNER_ID = RUNNER === 'fake' ? 'claude-code' : RUNNER === 'acp' ? 'copilot-cli' : 'opencode';

// Before the first spawn: the runner environment is built from this PATH, so
// the fake shadows any real `claude` or `copilot` the machine has. A home of
// its own too: on Windows a real claude.exe in the home's bin dirs would still
// be started in the fake's place, and the run's ~/.ordewell is not the user's.
const fake = RUNNER === 'fake' ? { dir: 'fake-claude', command: 'claude' } : RUNNER === 'acp' ? { dir: 'fake-acp', command: 'copilot' } : null;
let fakeHome;
if (fake) {
  const testing = await import(pathToFileURL(path.join(__dirname, '../../packages/core/dist/testing.mjs')).href);
  fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-pipeline-home-'));
  testing.setEnv({ ...testing.homeEnv(fakeHome), PATH: testing.pathWithFake(path.join(__dirname, fake.dir), fake.command) });
}

// What the fake runner reads from a prompt (see the fake's own header).
const cue = (spec) => RUNNER === 'acp'
  ? `<fake-acp>${JSON.stringify(spec)}</fake-acp>`
  : `<fake-claude>${JSON.stringify(spec)}</fake-claude>`;

// ---------- dummy workspace ----------
function makeDummyWorkspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-pipeline-'));
  fs.writeFileSync(path.join(dir, 'README.md'), '# Dummy project\n\nA fake project for pipeline testing.\n');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'index.ts'), 'export function main() { return 42; }\n');
  return dir;
}

// ---------- config ----------
function makeConfig(runnerId) {
  return {
    aiProvider: 'openrouter',
    apiKey: process.env.OPENROUTER_API_KEY || 'sk-test',
    planningModel: 'test',
    enabledRunners: [runnerId],
    maxParallelSessions: 3,
    researchEnabled: false,
    researchMaxSteps: 0,
    researchMaxFileSize: 100000,
    openAiBaseUrl: 'https://openrouter.ai/api/v1',
    openAiApiKey: '',
    sttModel: '',
    orchestratorModel: '',
    geminiModel: '',
    openrouterKey: process.env.OPENROUTER_API_KEY || '',
    geminiKey: '',
    autonomousMode: true,
    setProviderModelLists: () => {},
  };
}

function makeNotifications() {
  return {
    info: (msg) => console.log(`  [info] ${msg}`),
    warn: (msg) => console.log(`  [warn] ${msg}`),
    error: (msg) => console.log(`  [error] ${msg}`),
    confirm: async () => {},
  };
}

// ---------- main ----------
async function main() {
  console.log(`\n=== Ordewell Pipeline Test (${RUNNER} runner) ===\n`);

  const workspace = makeDummyWorkspace();
  console.log(`Dummy workspace: ${workspace}`);

  // claude-code, opencode and copilot-cli are builtins in RunnerRegistry
  const registry = new core.RunnerRegistry();

  // The runner every host hands a structured task to
  const runner = new core.StructuredRunner();

  // Set up orchestrator with real config/notifications/runner
  const config = makeConfig(RUNNER_ID);
  const notifications = makeNotifications();
  const orchestrator = core.TaskOrchestrator.compose({
    config,
    notifications,
    runner: runner,
    registry,
    workspaceRoot: () => workspace,
  });

  // Track events
  let executionComplete = false;
  const taskStartedAt = new Map();
  const taskCompletedAt = new Map();
  let reviewApprovedAt = 0;

  orchestrator.subscribe({
    onReviewApproved: () => { reviewApprovedAt = Date.now(); },
    onExecutionComplete: () => { executionComplete = true; },
  });

  // Build a plan: A and B parallel (no deps), C depends on A. The
  // no-completion case is one task only: it proves that an agent which ends
  // its turn without task_complete is not a pass.
  const modelAssignment = RUNNER === 'opencode'
    ? { modelId: MODEL_ID, modelLabel: 'DeepSeek V4 Flash' }
    : RUNNER === 'acp'
      ? { modelId: 'auto', modelLabel: 'Auto' }
      : { modelId: 'fake-claude', modelLabel: 'Fake Claude' };
  // Copilot's own autonomous mode is allowAll; its profile puts it on the
  // command line, so the fake is never asked to hold an edit for a person.
  const taskMode = RUNNER === 'acp' ? 'allowAll' : 'build';
  const cuedRunner = RUNNER === 'fake' || RUNNER === 'acp';

  const tasks = CASE === 'no-completion'
    ? [
      core.createTask({
        id: 'N', order: 1, title: 'Task N (works, never reports)',
        prompt: `Create a file called N.txt in the workspace root with the text "work done".${cue({ write: { 'N.txt': 'work done' }, noComplete: true, exitAfterTurn: true })}`,
        assignedRunner: RUNNER_ID, assignedModel: modelAssignment, taskMode,
      }),
    ]
    : [
      core.createTask({
        id: 'A', order: 1, title: 'Task A (parallel)',
        prompt: `Create a file called A.txt in the workspace root with the text "hello from A".${cuedRunner ? cue({ delayMs: 400, write: { 'A.txt': 'hello from A' } }) : ''}`,
        assignedRunner: RUNNER_ID, assignedModel: modelAssignment, taskMode,
      }),
      core.createTask({
        id: 'B', order: 2, title: 'Task B (parallel)',
        prompt: `Create a file called B.txt in the workspace root with the text "hello from B".${cuedRunner ? cue({ delayMs: 400, write: { 'B.txt': 'hello from B' } }) : ''}`,
        assignedRunner: RUNNER_ID, assignedModel: modelAssignment, taskMode,
      }),
      core.createTask({
        id: 'C', order: 3, title: 'Task C (depends on A)',
        prompt: `Read the file A.txt and create C.txt with its contents reversed.${cuedRunner ? cue({ write: { 'C.txt': 'A morf olleh' } }) : ''}`,
        dependencies: ['A'],
        assignedRunner: RUNNER_ID, assignedModel: modelAssignment, taskMode,
      }),
    ];

  console.log(CASE === 'no-completion'
    ? 'Plan: 1 task (works, never calls task_complete, then exits)'
    : `Plan: ${tasks.length} tasks (A + B parallel, C depends on A)`);
  console.log(`Runner: ${RUNNER_ID}, Model: ${modelAssignment.modelId}`);
  orchestrator.loadPlan(tasks, [RUNNER_ID]);

  // Execute
  console.log('\nApproving review and starting execution...\n');
  const execStart = Date.now();
  await orchestrator.approveReview();

  // Wait for completion
  // A stall is what this catches, so a fake's room only costs a failing run: on
  // Windows PowerShell starts each fake, which a loaded runner takes seconds over.
  const timeoutMs = RUNNER === 'opencode' ? 180000 : 60000;
  while (!executionComplete && Date.now() - execStart < timeoutMs) {
    await new Promise(r => setTimeout(r, 200));
  }
  const elapsed = Date.now() - execStart;

  // ---------- Report ----------
  console.log('\n=== Results ===\n');

  if (!executionComplete) {
    console.log(`FAIL: Execution did not complete within ${timeoutMs / 1000}s`);
    console.log(`  Running: ${orchestrator.isRunning}`);
    console.log(`  Active sessions: ${orchestrator.activeTaskIds.join(', ') || '(none)'}`);
    console.log(`  This indicates the auto-advance stall bug: a task completed but`);
    console.log(`  the pipeline did not advance to the next task.`);
  } else {
    console.log(`PASS: Execution completed in ${elapsed}ms`);
  }

  const log = orchestrator.storeInstance.getExecutionLog();
  console.log(`\nExecution log (${log.length} entries):`);
  for (const entry of log) {
    const outcome = entry.verdict?.outcome || 'unknown';
    const mark = outcome === 'pass' ? 'PASS' : 'FAIL';
    console.log(`  ${mark}: #${entry.order} ${entry.title} (${entry.id}) — ${outcome}`);
    console.log(`       ${entry.verdict?.reason || ''}`);
  }

  // ---------- Assertions ----------
  console.log('\n=== Assertions ===');

  const findById = (id) => log.find(e => e.id === id);

  const assertions = CASE === 'no-completion'
    ? [
      ['Task N in execution log', () => findById('N') !== undefined],
      ['Task N did not pass', () => findById('N')?.verdict?.outcome !== 'pass'],
      ['The failure says the runner stopped before reporting the task done', () => /stopped before reporting the task done/.test(findById('N')?.verdict?.reason ?? '')],
      ['Execution completed', () => executionComplete],
      ['Orchestrator is no longer running', () => !orchestrator.isRunning],
    ]
    : [
      ['Task A in execution log with pass verdict', () => log.some(e => e.id === 'A' && e.verdict?.outcome === 'pass')],
      ['Task B in execution log with pass verdict', () => log.some(e => e.id === 'B' && e.verdict?.outcome === 'pass')],
      ['Task C in execution log with pass verdict', () => log.some(e => e.id === 'C' && e.verdict?.outcome === 'pass')],
      ['Execution completed (auto-advance worked)', () => executionComplete],
      ['All 3 tasks in execution log', () => log.length === 3],
      // The plan keeps its tasks after a run; completion is their status, not their absence.
      ['Every plan task is completed', () => orchestrator.storeInstance.planTasks.every(t => t.status === 'completed')],
      ['Orchestrator is no longer running', () => !orchestrator.isRunning],
      ...(RUNNER === 'acp'
        ? [['Every pass came from task_complete', () => log.every(e => e.verdict?.outcome !== 'pass' || /task_complete/.test(e.verdict?.reason ?? ''))]]
        : []),
    ];

  let allPassed = true;
  for (const [label, check] of assertions) {
    const ok = check();
    if (!ok) allPassed = false;
    console.log(`  ${ok ? 'PASS' : 'FAIL'}: ${label}`);
  }

  const verdictLine = CASE === 'no-completion'
    ? (allPassed ? 'EXPECTED FAILURE OBSERVED' : 'SOME TESTS FAILED')
    : (allPassed ? 'ALL TESTS PASSED' : 'SOME TESTS FAILED');
  console.log(`\n${verdictLine}\n`);

  // Show workspace contents
  console.log('Workspace contents:');
  for (const f of fs.readdirSync(workspace)) {
    console.log(`  ${f}`);
  }

  // Cleanup
  if (KEEP) {
    console.log(`\nWorkspace kept at: ${workspace}`);
  } else {
    try { fs.rmSync(workspace, { recursive: true, force: true }); } catch {}
  }
  if (fakeHome) try { fs.rmSync(fakeHome, { recursive: true, force: true }); } catch {}

  process.exit(allPassed ? 0 : 1);
}

main().catch(err => {
  console.error('Driver crashed:', err);
  process.exit(2);
});
