/*
 * The owner's rule end to end (ADR-0056 M8, M9): under Full with autorun a
 * child plan researches the web, changes files, runs the tests, pushes and
 * opens a pull request, and ends done with nobody asked, one level down and
 * two. Git, the scripts and the remote are real; the planner, the runners, the
 * web and `gh` are stand-ins.
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { fakeConfig, pathWithFake, patient, removeDir, setEnv } from '../../testing';
import { RUN_SETTINGS_DEFAULTS } from '../SettingsService';
import { SUBMIT, check, childTask, delegated, git, removeRepos, taskOf, tree, writingRunner } from './delegationTestKit';
import { NOT_YET, type PlannerTurn } from './sessionTestKit';

/** A folder outside every repository, with a `gh` that writes down what it was asked. One for the file: the PATH a script gets is read once per process. */
let dir: string;
let restore: () => void;
beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'ordewell-outside-')));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'gh.js'), `require('fs').appendFileSync(${JSON.stringify(join(dir, 'gh.txt'))}, process.argv.slice(2).join(' ') + '\\n');\n`);
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\nexec node '${join(bin, 'gh.js')}' "$@"\n`);
  chmodSync(join(bin, 'gh'), 0o755);
  writeFileSync(join(bin, 'gh.cmd'), '@node "%~dp0gh.js" %*\r\n');
  restore = setEnv({ PATH: pathWithFake(bin, 'gh') });
});
afterEach(removeRepos);
afterAll(async () => {
  restore();
  await removeDir(dir);
});

/** On Windows the shim by its whole name: a script's PATH gets the machine's own folders back, and a `gh.exe` in any of them is started before a `gh.cmd`. */
const GH = process.platform === 'win32' ? 'gh.cmd' : 'gh';

const quiet = { signal: new AbortController().signal };
const PAGE = 'https://docs.example.com/api';

/** A remote that is a folder, and the pull requests asked for from now on. */
function outside(name: string) {
  const remote = join(dir, `${name}.git`);
  mkdirSync(remote);
  git(remote, 'init', '-q', '--bare', '-b', 'main');
  const lines = () => (existsSync(join(dir, 'gh.txt')) ? readFileSync(join(dir, 'gh.txt'), 'utf8').trim().split(/\r?\n/) : []);
  const before = lines().length;
  return { remote, pullRequests: () => lines().slice(before) };
}

const script = (id: string, order: number, dependencies: string[], commands: string[][]) => ({ id, order, title: `Script ${id}`, description: id, type: 'script', sliceType: 'AFK', dependencies, commands });

it.each([1, 2] as const)('a child at depth %i goes from the web to a pull request with nobody asked, under Full with autorun', async (depth) => {
  const { remote, pullRequests } = outside(`depth-${depth}`);
  const read: { text: string; isError?: boolean }[] = [];
  const asked: unknown[] = [];
  const WORK: PlannerTurn = async (tools, text) => {
    read.push(await tools.fetch!({ url: PAGE }, quiet));
    await SUBMIT([
      childTask('a', 1),
      // The test reads what the change wrote, from the plan's own checkout.
      script('test', 2, ['a'], [['git', 'show', 'HEAD:a.txt']]),
      script('ship', 3, ['test'], [['git', 'push', remote, 'HEAD:refs/heads/from-child'], [GH, 'pr', 'create', '--head', 'from-child', '--title', 'It-works']]),
    ])(tools, text);
  };
  const answered: string[] = [];
  const ENDS = (summary: string): PlannerTurn => async (tools) => {
    const reply = await tools.taskComplete!({ status: 'done', summary, commit: { subject: summary } }, quiet);
    answered.push(`${summary}: ${reply.text}`);
    // A wake can come before the run has settled, on a slow machine: the planner ends its turn there and reports at the next.
    if (reply.isError && reply.text.startsWith('Not done yet')) return NOT_YET;
    if (reply.isError) throw new Error(reply.text);
  };
  const deeper = { id: 'e', order: 1, title: 'Deeper', description: 'e', type: 'delegated', goal: 'Ship it', budget: { tokens: 3_000_000 }, protectedPaths: ['tests/'], sliceType: 'AFK', autonomy: 'AFK', dependencies: [] };
  const gate = { id: 'gate', order: 2, title: 'Read the deeper plan', description: 'c', type: 'ai', prompt: 'read it', taskMode: 'plan', readOnly: true, sliceType: 'AFK', autonomy: 'AFK', dependencies: ['e'] };
  const works = [WORK, ENDS('Shipped')];

  const { parent } = tree(depth === 1 ? works : [SUBMIT([deeper, gate]), ENDS('Shipped below')], {
    broadcast: (message) => { if (message.type === 'approval_request') asked.push(message); },
    config: fakeConfig({ autonomousMode: true, approvalMode: 'auto' }),
    settings: { run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off', autorun: true, delegationTokens: 20_000_000 } },
    runner: writingRunner({ a: ['a.txt'] }),
    tasks: [delegated({ budget: { tokens: 12_000_000 } }), check({ taskMode: 'plan', readOnly: true })],
    below: { e: works },
    seals: true,
    web: { resolveHost: async () => ['93.184.216.34'], transport: async () => new Response('How the API works.', { headers: { 'content-type': 'text/plain' } }) as never },
  });
  await parent.execute({ command: 'run_plan' }, { kind: 'user' });
  await vi.waitFor(() => expect(taskOf(parent, 'd')?.status, `${taskOf(parent, 'd')?.outputSummary?.reviewReason} ${answered.join('\n')}`).toBe('completed'), { timeout: 28_000 });

  expect(read[0]).toMatchObject({ text: expect.stringContaining('How the API works.') });
  expect(read[0].isError).toBeFalsy();
  expect(git(remote, 'show', 'from-child:a.txt')).toBe('written by a');
  expect(pullRequests()).toEqual([expect.stringContaining('pr create --head from-child')]);
  expect(asked).toEqual([]);
  parent.destroy();
}, patient(60_000));
