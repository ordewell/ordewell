import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DemoRecording } from '../demo/recording';
import { DemoComputer } from './demoComputer';

/*
 * What the demo's player answers and tells, call by call, as a file that
 * OrdewellKit's DemoComputerTests hold `DemoComputer.swift` to: the page is
 * played here over the one, and by the app over the other. Each answer and
 * frame is there by its kind and a hash of its JSON, its keys in order.
 */

const RECORDING = resolve(__dirname, '../../../../../ios/OrdewellKit/Sources/OrdewellKit/Resources/demo-recording.json');
const TRACE = resolve(__dirname, '../../../../../ios/OrdewellKit/Tests/demo-trace.json');
const START = Date.parse('2026-03-02T10:00:00.000Z');
const NEW = 'session-0123456789abcdef0123456789abcdef';
const RECIPES = 'workspace=%2Fdemo%2Frecipe-box';
const MAIN = '/api/sessions/demo-recipes';
const PLAN = '/api/plans/demo-recipes';
const CHILD = `${MAIN}/children/demo-shopping-list`;

type Step = { wait: number } | { follow: string } | { call: string; body?: unknown };

/** Everything the page asks for, each at least once, over both sessions that move, to the end of each. */
const STEPS: Step[] = [
  { call: 'GET /api/workspaces' },
  { call: 'GET /api/workspaces/projects' },
  { call: `GET /api/sessions?${RECIPES}` },
  { call: 'GET /api/sessions?workspace=%2Fdemo%2Ftrail-map' },
  { call: `GET /api/settings?${RECIPES}&sessionId=demo-recipes` },
  { call: `GET /api/runners?${RECIPES}` },
  { call: `GET /api/models?${RECIPES}` },
  { call: `GET /api/skills?${RECIPES}` },
  { follow: `/ws/session/demo-recipes?${RECIPES}&parts=1` },
  { call: `POST ${MAIN}/load?${RECIPES}&part=chat` },
  { call: `POST ${MAIN}/load?${RECIPES}&part=plan&light=1` },
  { call: `POST ${MAIN}/load?${RECIPES}&part=chat&before=2026-03-02T09%3A11%3A00.000Z` },
  { call: `POST ${MAIN}/load?${RECIPES}&part=chat&since=demo.0` },
  { call: `POST ${MAIN}/load?${RECIPES}&part=task&task=r2` },
  { call: `GET ${MAIN}/tasks/r3/log` },
  { call: `GET ${MAIN}/tasks/r3/log/1?blocks=1` },
  { call: `GET ${MAIN}/tasks/r7/log` },
  { call: `GET ${PLAN}/tasks/r2/diff?${RECIPES}` },
  { call: `GET ${PLAN}/tasks/r2/diff?${RECIPES}&repo=.&path=src%2Fsaved%2Fstore.ts` },
  { call: `GET ${PLAN}/tasks/r3/diff?${RECIPES}` },
  { call: `GET ${MAIN}/children` },
  { call: `GET ${MAIN}/tree?from=1` },
  { follow: `/ws/session/demo-recipes/child/demo-shopping-list?${RECIPES}` },
  { call: `GET ${CHILD}?${RECIPES}` },
  { call: `GET ${CHILD}/tasks/s2/log/1` },
  { call: `GET ${CHILD}/tasks/s1/diff` },
  { wait: 7 },
  // In the middle of the planner's turn.
  { call: `POST ${MAIN}/load?${RECIPES}&part=chat` },
  { call: `POST ${CHILD}/message?${RECIPES}`, body: { message: 'Keep it short' } },
  { call: `POST ${CHILD}/tasks/s2/message?${RECIPES}`, body: { message: 'And cups?' } },
  { call: `POST ${CHILD}/tasks/s2/stop?${RECIPES}`, body: {} },
  { wait: 6 },
  { call: `POST ${MAIN}/attachments?${RECIPES}`, body: { name: 'Kitchen.jpg', mime: 'image/jpeg', data: 'QUJDRA==' } },
  { call: `POST ${PLAN}/converse/message?${RECIPES}`, body: { message: 'Could the button be “blue”?\nOr green, é?', attachments: [{ id: 'file-1', name: 'Kitchen.jpg', kind: 'image', sha256: 'e12e115acf4552b2568b55e93cbd39394c4ef81c82447fafc997882a02d23677' }] } },
  { call: `GET ${MAIN}/attachments/e12e115acf4552b2568b55e93cbd39394c4ef81c82447fafc997882a02d23677?${RECIPES}&preview=1` },
  { call: `GET ${MAIN}/attachments/0000000000000000000000000000000000000000000000000000000000000000?${RECIPES}` },
  { call: `POST ${PLAN}/converse/queue?${RECIPES}`, body: { message: 'And larger' } },
  { wait: 1.5 },
  { call: `POST ${PLAN}/planning/stop?${RECIPES}`, body: {} },
  { call: `PATCH /api/settings`, body: { run: { autorun: true }, env: { AI_PROVIDER: 'codex', ORDEWELL_MAX_PARALLEL: '5' }, autonomousMode: true, sessionId: 'demo-recipes' } },
  { call: `PUT /api/runners/codex?${RECIPES}`, body: { enabled: false, sessionId: 'demo-recipes' } },
  { call: `GET /api/runners?${RECIPES}` },
  { call: `POST ${PLAN}/tasks/r7/card-edit?${RECIPES}`, body: { kind: 'runner', runner: 'codex' } },
  { call: `POST ${PLAN}/tasks/r7/card-edit?${RECIPES}`, body: { kind: 'mode', mode: 'plan' } },
  { call: `POST ${PLAN}/tasks/r3/message?${RECIPES}`, body: { message: 'Thanks', attachments: [] } },
  { wait: 20 },
  { call: `GET /api/sessions?${RECIPES}` },
  { call: `POST ${PLAN}/escalations/answer?${RECIPES}`, body: { id: 'input:r5:1', option: 'reply', note: 'Keep the saved one' } },
  { call: `POST ${PLAN}/escalations/answer?${RECIPES}`, body: { id: 'input:r5:1', option: 'reply', note: 'Again' } },
  { wait: 12 },
  { call: `POST ${PLAN}/execute-command?${RECIPES}`, body: { command: 'stop_run' } },
  { call: `POST ${PLAN}/execute-command?${RECIPES}`, body: { command: 'skip_task', task: 'r8' } },
  { call: `POST ${PLAN}/conversation/compact?${RECIPES}`, body: {} },
  { call: `POST ${PLAN}/execute-command?${RECIPES}`, body: { command: 'answer_approval', task: 'r6', approval: 'a1', answer: 'deny', note: 'Leave them' } },
  { wait: 40 },
  { call: `POST ${MAIN}/load?${RECIPES}` },
  { call: `GET ${MAIN}?${RECIPES}` },
  { call: `POST ${CHILD}/message?${RECIPES}`, body: { message: 'Hello?' } },
  { call: `POST ${PLAN}/isolation/merge?${RECIPES}`, body: {} },
  { call: `POST ${PLAN}/isolation/merge?${RECIPES}`, body: {} },
  { call: 'GET /api/sessions/nobody' },
  { follow: `/ws/session/${NEW}?${RECIPES}&parts=1` },
  { call: `POST ${`/api/plans/${NEW}/converse/start`}?${RECIPES}`, body: { goal: 'Add a dark theme' } },
  { call: `POST ${`/api/plans/${NEW}/converse/start`}?${RECIPES}`, body: { goal: 'Again' } },
  { call: `POST ${`/api/plans/${NEW}/execute`}?${RECIPES}` },
  { wait: 9 },
  { call: `POST ${`/api/plans/${NEW}/execute`}?${RECIPES}` },
  { wait: 40 },
  { call: `POST ${`/api/sessions/${NEW}/load`}?${RECIPES}&part=chat` },
];

/** JSON with its keys in order, as both sides write it. */
function ordered(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(ordered).join(',')}]`;
  if (typeof value === 'object' && value !== null) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${ordered((value as Record<string, unknown>)[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

function mark(kind: string, text: string): string {
  return `${kind} ${createHash('sha256').update(ordered(JSON.parse(text))).digest('hex').slice(0, 16)}`;
}

beforeEach(() => { vi.useFakeTimers({ now: START }); });
afterEach(() => { vi.useRealTimers(); });

// `vitest run -u` in packages/ui writes it after a change to the recording or its player.
it('answers and tells what the app\'s player is held to', async () => {
  const recording = JSON.parse(readFileSync(RECORDING, 'utf8')) as DemoRecording;
  const computer = new DemoComputer(recording);
  let told: string[] = [];
  let sockets = 0;
  const trace: unknown[] = [];
  for (const step of STEPS) {
    told = [];
    let answer: string | undefined;
    if ('wait' in step) await vi.advanceTimersByTimeAsync(step.wait * 1000);
    else if ('follow' in step) {
      const socket = sockets++;
      computer.follow(step.follow, (frame) => { told.push(`${socket} ${mark((JSON.parse(frame) as { type: string }).type, frame)}`); });
    } else {
      const [method, target] = step.call.split(' ') as [string, string];
      const { status, body } = await computer.call(method, target, step.body === undefined ? undefined : JSON.stringify(step.body));
      answer = mark(String(status), body);
    }
    // What the step set off at once, before any time goes by.
    await vi.advanceTimersByTimeAsync(0);
    const asked = 'call' in step && step.body !== undefined ? { ...step, body: JSON.stringify(step.body) } : step;
    trace.push({ ...asked, ...(answer === undefined ? {} : { answer }), ...(told.length > 0 ? { told } : {}) });
  }
  expect(trace.flatMap((step) => (step as { told?: string[] }).told ?? []).length).toBeGreaterThan(100);
  await expect(`${JSON.stringify({ start: START, steps: trace }, null, 1)}\n`).toMatchFileSnapshot(TRACE);
});
