import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { runInNewContext } from 'vm';
import type { FakeRunnerSession } from '@ordewell/core/testing';

/** What a runner hands `task_complete`. */
export type TaskCompleteArgs = Parameters<FakeRunnerSession['reportComplete']>[0];

/**
 * What `ordewell demo` runs (ADR-0079): an invented library, a goal, the plan
 * a scripted planner proposes for it, the edit a scripted user makes, and what
 * each scripted runner does in its worktree. Nothing here is an agent: every
 * line and every file is fixed, except the check, which really runs the tests.
 */

export const DEMO_GOAL = 'Add a slugify() helper to tinyslug, with tests and docs';

/** The throwaway repository's first commit. */
export const DEMO_REPO_FILES: Readonly<Record<string, string>> = {
  'package.json': `${JSON.stringify({ name: 'tinyslug', version: '0.1.0', private: true, main: 'src/index.js' }, null, 2)}\n`,
  'README.md': '# tinyslug\n\nA tiny string library.\n',
  'src/index.js': 'module.exports = {};\n',
};

/** A scripted stand-in for a coding agent: a name and nothing behind it. */
export interface StandIn {
  name: string;
}

export const STAND_INS = {
  ada: { name: 'Ada' },
  bo: { name: 'Bo' },
  cy: { name: 'Cy' },
  dee: { name: 'Dee' },
} as const satisfies Record<string, StandIn>;

export type StandInKey = keyof typeof STAND_INS;

/** One step of a scripted runner: a line it says, then a pause, then an optional effect in its worktree. */
interface Step {
  say: string;
  pauseMs: number;
  act?: (cwd: string) => void;
}

/** What a scripted runner does for one task: its steps, then its `task_complete` report. */
export interface Script {
  steps: (cwd: string) => Step[];
  report: (cwd: string) => TaskCompleteArgs;
}

export interface DemoTask {
  /** The task id in the plan; stable, so the scripts can be found by it. */
  id: string;
  title: string;
  prompt: string;
  standIn: StandInKey;
  dependencies: string[];
  /** Set on the check: its fix and how many rounds it may take (ADR-0045). */
  loop?: { body: string[]; maxRounds: number };
  script: Script;
}

function write(cwd: string, file: string, content: string): void {
  const at = join(cwd, ...file.split('/'));
  mkdirSync(dirname(at), { recursive: true });
  writeFileSync(at, content);
}

function append(cwd: string, file: string, content: string): void {
  const at = join(cwd, ...file.split('/'));
  writeFileSync(at, readFileSync(at, 'utf8') + content);
}

/** Planted: runs of punctuation become runs of dashes, which the tests catch. */
const SLUGIFY_FIRST = `/** Lower-case words joined by dashes. */
function slugify(text) {
  return text.toLowerCase().replace(/[^a-z0-9]/g, '-');
}

module.exports = { slugify };
`;

const SLUGIFY_FIXED = `/** Lower-case words joined by single dashes, none at either end. */
function slugify(text) {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

module.exports = { slugify };
`;

const TESTS = `const { slugify } = require('../src/slugify');

const cases = [
  ['Hello World', 'hello-world'],
  ['Hello,  World!', 'hello-world'],
  ['  Ordewell 0.14  ', 'ordewell-0-14'],
];
let failed = 0;
for (const [input, want] of cases) {
  const got = slugify(input);
  if (got !== want) {
    failed += 1;
    console.log(\`FAIL slugify(\${JSON.stringify(input)}) gives \${JSON.stringify(got)}, not \${JSON.stringify(want)}\`);
  }
}
console.log(\`\${cases.length - failed} of \${cases.length} passed\`);
process.exitCode = failed ? 1 : 0;
`;

/** What the check runs: the tests as the check's own worktree holds them. */
export const CHECK_COMMAND = 'test/slugify.test.js';

/**
 * Runs the worktree's tests and reads what they printed: each failure, and
 * the tally. In this process, in a context of their own, because the
 * standalone binary has no `node` to spawn (ADR-0065); a tiny CommonJS loader
 * is all two scripted files need.
 */
function runTests(cwd: string): { passed: boolean; failures: string[]; tally: string } {
  const printed: string[] = [];
  const proc: { exitCode?: number } = {};
  const load = (file: string): unknown => {
    const module = { exports: {} };
    const requireBeside = (spec: string) => load(join(dirname(file), spec.endsWith('.js') ? spec : `${spec}.js`));
    const body = runInNewContext(`(function (module, exports, require, console, process) {\n${readFileSync(file, 'utf8')}\n})`, {}, { filename: file });
    body(module, module.exports, requireBeside, { log: (...args: unknown[]) => printed.push(args.map(String).join(' ')) }, proc);
    return module.exports;
  };
  try {
    load(join(cwd, ...CHECK_COMMAND.split('/')));
  } catch (error) {
    printed.push(`FAIL ${(error as Error)?.message ?? error}`);
    proc.exitCode = 1;
  }
  return {
    passed: !proc.exitCode,
    failures: printed.filter((line) => line.startsWith('FAIL ')).map((line) => line.slice('FAIL '.length)),
    tally: printed.find((line) => / of \d+ passed$/.test(line)) ?? 'the tests did not run',
  };
}

/** The tasks the scripted planner proposes, before the edit. */
export const PLANNED: readonly DemoTask[] = [
  {
    id: 'slugify',
    title: 'Write slugify()',
    prompt: 'Add slugify(text) to src/slugify.js and export it from src/index.js.',
    standIn: 'ada',
    dependencies: [],
    script: {
      steps: () => [
        { say: 'reading src/index.js', pauseMs: 2600 },
        { say: 'writing src/slugify.js', pauseMs: 3600, act: (cwd) => write(cwd, 'src/slugify.js', SLUGIFY_FIRST) },
        { say: 'exporting it from src/index.js', pauseMs: 2600, act: (cwd) => write(cwd, 'src/index.js', "module.exports = { ...require('./slugify') };\n") },
      ],
      report: () => ({ status: 'done', summary: 'Added slugify() in src/slugify.js, exported from src/index.js.', commit: { subject: 'Add slugify()' } }),
    },
  },
  {
    id: 'tests',
    title: 'Write its tests',
    prompt: 'Write tests for slugify() in test/slugify.test.js, runnable with node alone.',
    standIn: 'bo',
    dependencies: [],
    script: {
      steps: () => [
        { say: 'listing the cases: spaces, punctuation, padding', pauseMs: 3600 },
        { say: 'writing test/slugify.test.js', pauseMs: 4600, act: (cwd) => write(cwd, 'test/slugify.test.js', TESTS) },
      ],
      report: () => ({ status: 'done', summary: 'Three cases in test/slugify.test.js; run with node test/slugify.test.js.', commit: { subject: 'Test slugify()' } }),
    },
  },
  {
    id: 'docs',
    title: 'Document it in the README',
    prompt: 'Add a Usage section for slugify() to README.md.',
    standIn: 'cy',
    dependencies: [],
    script: {
      steps: () => [
        { say: 'reading README.md', pauseMs: 2200 },
        { say: 'adding a Usage section', pauseMs: 4000, act: (cwd) => append(cwd, 'README.md', "\n## Usage\n\n```js\nconst { slugify } = require('tinyslug');\nslugify('Hello, World!'); // 'hello-world'\n```\n") },
      ],
      report: () => ({ status: 'done', summary: 'README.md has a Usage section for slugify().', commit: { subject: 'Document slugify() in the README' } }),
    },
  },
  {
    id: 'check',
    title: 'Check: run the tests',
    prompt: `Run ${CHECK_COMMAND} and report what fails.`,
    standIn: 'dee',
    dependencies: ['slugify', 'tests'],
    loop: { body: ['fix'], maxRounds: 3 },
    script: {
      steps: () => [{ say: `running ${CHECK_COMMAND} on this branch`, pauseMs: 3600 }],
      report: (cwd) => {
        const { passed, failures, tally } = runTests(cwd);
        if (passed) return { status: 'done', summary: `${CHECK_COMMAND}: ${tally}.` };
        const findings = failures.map((title) => ({ severity: 'major' as const, title }));
        return { status: 'failed', summary: `${CHECK_COMMAND}: ${tally}.`, reason: failures[0] ?? tally, findings };
      },
    },
  },
  {
    id: 'fix',
    title: 'Fix what the check found',
    prompt: 'Make the failing slugify() cases pass.',
    standIn: 'ada',
    dependencies: ['check'],
    script: {
      steps: () => [
        { say: 'reading the check\'s finding', pauseMs: 2600 },
        { say: 'collapsing runs of separators and trimming the ends', pauseMs: 4600, act: (cwd) => write(cwd, 'src/slugify.js', SLUGIFY_FIXED) },
      ],
      report: () => ({ status: 'done', summary: 'slugify() collapses separator runs and trims dashes at the ends.', commit: { subject: 'Collapse repeated dashes in slugify()' } }),
    },
  },
];

/** The task the scripted user adds before running: the edit the plan waits for. */
export const ADDED: DemoTask = {
  id: 'changelog',
  title: 'Add a changelog entry',
  prompt: 'Add an Unreleased entry for slugify() to CHANGELOG.md.',
  standIn: 'cy',
  dependencies: ['docs', 'check'],
  script: {
    steps: () => [
      { say: 'writing CHANGELOG.md', pauseMs: 3600, act: (cwd) => write(cwd, 'CHANGELOG.md', '# Changelog\n\n## Unreleased\n\n- Added `slugify()`.\n') },
    ],
    report: () => ({ status: 'done', summary: 'CHANGELOG.md has an Unreleased entry for slugify().', commit: { subject: 'Add a changelog entry for slugify()' } }),
  },
};

export const DEMO_TASKS: readonly DemoTask[] = [...PLANNED, ADDED];
