import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { patient } from '@ordewell/core/testing';
import { aiTask, Headless, submits, type Ran } from './headlessKit';

/*
 * A script reads `--json` with JSON.parse, so stdout is that one document and
 * nothing else, also when the command has to start the daemon first.
 */

let ordewell: Headless;
let cwd: string;
let session: string;

/** The command on a machine with no daemon running. */
async function cold(args: string[]): Promise<Ran> {
  await ordewell.run(cwd, ['stop', '--server']);
  return ordewell.run(cwd, args);
}

beforeAll(async () => {
  ordewell = await Headless.start({ daemon: false });
  cwd = ordewell.workspace('json');
}, patient(60_000));

afterAll(async () => {
  await ordewell?.run(cwd, ['stop', '--server']);
  await ordewell?.stop();
}, patient(60_000));

/** Whether the command starts a daemon; `local` ones work on the files. */
type Daemon = 'starts' | 'local';

const answered: [string, Daemon, () => string[]][] = [
  ['status', 'starts', () => ['status', '--json']],
  ['status of a session', 'starts', () => ['status', '--session-id', session, '--json']],
  ['plan, the last one', 'starts', () => ['plan', '--json']],
  ['sessions list', 'starts', () => ['sessions', 'list', '--json']],
  ['plans', 'starts', () => ['plans', session, '--json']],
  ['leftovers', 'starts', () => ['leftovers', '--json']],
  ['delegation', 'starts', () => ['delegation', '--json']],
  ['delegation, a retired word', 'starts', () => ['delegation', 'tasks', '5', '--json']],
  ['delegation off', 'starts', () => ['delegation', 'off', '--json']],
  ['run', 'starts', () => ['run', '--unattended', '--json']],
  ['add-task', 'starts', () => ['add-task', '--title', 'One more', '--json']],
  ['skills', 'local', () => ['skills', '--json']],
  ['sessions restore --list', 'local', () => ['sessions', 'restore', '--list', '--json']],
  ['sessions fingerprint', 'local', () => ['sessions', 'fingerprint', session, '--json']],
];

const refused: [string, () => string[]][] = [
  ['status', () => ['status', '--session-id', 'session-none', '--json']],
  ['plan', () => ['plan', '--session-id', 'session-none', '--json']],
  ['plan --reply', () => ['plan', '--reply', 'yes', '--session-id', 'session-none', '--json']],
  ['plans', () => ['plans', '--session-id', 'session-none', '--json']],
  ['run', () => ['run', '--session-id', 'session-none', '--json']],
  ['add-task', () => ['add-task', '--title', 'x', '--session-id', 'session-none', '--json']],
  ['delegation', () => ['delegation', 'banana', '--json']],
  ['leftovers', () => ['leftovers', '--bogus', '--json']],
  ['sessions fingerprint', () => ['sessions', 'fingerprint', 'session-none', '--json']],
  ['sessions restore --list', () => ['sessions', 'restore', 'extra', '--list', '--json']],
];

describe('a command with --json, from a home where no daemon runs', () => {
  it('`plan --goal` puts one document on stdout and the daemon\'s start on stderr', async () => {
    const planned = await cold(['plan', '--goal', ordewell.goal('one', [submits([aiTask('notes', 1)])]), '--json']);

    expect(planned, planned.stderr).toMatchObject({ code: 0 });
    expect(planned.stderr).toContain('Server started on http://127.0.0.1:');
    session = (JSON.parse(planned.stdout) as { sessionId: string }).sessionId;
  }, patient(90_000));

  it.each(answered)('%s: stdout is the one document', async (_name, daemon, args) => {
    const ran = await cold(args());

    expect(ran, ran.stderr).toMatchObject({ code: 0 });
    expect(() => JSON.parse(ran.stdout), ran.stdout).not.toThrow();
    expect(ran.stderr.includes('Server started on')).toBe(daemon === 'starts');
  }, patient(90_000));

  it.each(refused)('%s, refused: stdout is empty and the reason is on stderr', async (_name, args) => {
    const ran = await cold(args());

    expect(ran.code, ran.stderr).not.toBe(0);
    expect(ran.stdout).toBe('');
    expect(ran.stderr).not.toBe('');
  }, patient(90_000));

  it('a planner that asks and gets no answer still leaves one document', async () => {
    const asked = await cold(['plan', '--goal', ordewell.goal('ask', [{ text: 'Which one?' }]), '--json']);

    expect(asked, asked.stderr).toMatchObject({ code: 3 });
    expect(JSON.parse(asked.stdout)).toMatchObject({ awaitsAnswer: true });
    expect(asked.stderr).toContain('Server started on');
  }, patient(90_000));

  it('`web --daemon`, whose result that line is, keeps it on stdout', async () => {
    const started = await cold(['web', '--daemon']);
    const again = await ordewell.run(cwd, ['web', '--daemon']);

    expect(started.stdout).toMatch(/^Server started on http:\/\/127\.0\.0\.1:\d+ \(PID \d+\)\n$/);
    expect(again.stdout).toMatch(/^Server already running on http:\/\/127\.0\.0\.1:\d+\n$/);
  }, patient(90_000));
});
