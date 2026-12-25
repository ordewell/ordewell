import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { fakeConfig, pathWithFake, patient, removeDir, setEnv } from '../../testing';
import { clearAugmentedPathCache } from '../../utils/shellPath';
import { createEmptyPlan } from '../../models/Task';
import { closeSessions, makeSession, testWorkspace } from './sessionTestKit';

/*
 * A checkpoint seeds the next context with the decision record (ADR-0067): on
 * each backend, nothing faked but the agent's binary, the planner records as it
 * goes, the user compacts, and the fresh session the next message starts is
 * told the record, the constraint in the user's own words, and where things are.
 */

const FAKE_CLAUDE = resolve(__dirname, '../../../../../bench/pipeline/fake-claude');
const FAKE_ACP = resolve(__dirname, '../../../../../bench/pipeline/fake-acp');

const dirs: string[] = [];
const restores: Array<() => void> = [];
// The spawn PATH is resolved once per process: each backend's fake must be found on the PATH its test sets.
beforeEach(() => clearAugmentedPathCache());
afterEach(async () => {
  await closeSessions();
  while (restores.length) restores.pop()!();
  while (dirs.length) await removeDir(dirs.pop()!);
  clearAugmentedPathCache();
});

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ordewell-record-')));
  dirs.push(dir);
  return dir;
}

const CONSTRAINT = 'Never add a runtime dependency.';
const GOAL = `Build a JSON parser. ${CONSTRAINT}`;
const RECORDED = {
  entries: [
    { kind: 'decision', text: 'Stream with a pull parser', why: 'the files are large' },
    { kind: 'constraint', text: CONSTRAINT },
    { kind: 'decision', text: 'Released v0.1', why: 'the parser compiled' },
    { kind: 'decision', text: 'Read in 64 kB chunks', why: 'the files are large' },
  ],
};
/** What the cleanup each checkpoint opens with sends: status retired, two decisions merged. */
const CLEANED = {
  entries: [{ kind: 'decision', text: 'Stream with a pull parser, in 64 kB chunks', why: 'the files are large', supersedes: ['D1', 'D3'] }],
  retire: [{ id: 'D2', reason: 'the release is out' }],
};
const WHERE = 'The parser is half planned; the planner waits on the user to pick an error format.';

interface Said { sessionId: string; prompt?: string; tool?: string; reply?: { text: string; isError: boolean } }
const said = (log: string): Said[] => readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Said);

/** What every backend's restart is checked by: the first prompt of the session after the checkpoint. */
function expectSeeded(prompt: string | undefined) {
  expect(prompt).toContain('<decision_record>');
  expect(prompt).toContain('- D4: Stream with a pull parser, in 64 kB chunks. Why: the files are large');
  // Closed entries stay on the plan and are told to no fresh session.
  expect(prompt).not.toMatch(/Released v0\.1|- D1:|- D2:|- D3:/);
  expect(prompt).toContain(`- C1: "${CONSTRAINT}"`);
  expect(prompt).toContain(`Where we are:\n${WHERE}`);
}

describe('a compaction restarts the planner seeded with the decision record', () => {
  it('on Claude Code', async () => {
    const state = tempDir();
    const log = join(state, 'said.jsonl');
    restores.push(setEnv({ PATH: pathWithFake(FAKE_CLAUDE, 'claude', process.env.PATH), FAKE_CLAUDE_STATE: state, FAKE_CLAUDE_LOG: log }));
    const cue = (spec: unknown) => `<fake-claude>${JSON.stringify(spec)}</fake-claude>`;
    const before = join(state, 'before.json');
    const after = join(state, 'after.json');
    writeFileSync(before, JSON.stringify([[['record', RECORDED]], [], [], [['task_query', { catalog: true }], ['record', CLEANED]], { text: `<conversation_summary>${WHERE}</conversation_summary>` }]));
    writeFileSync(after, JSON.stringify([[]]));
    const session = makeSession({ workspaceRoot: () => state, config: fakeConfig({ aiProvider: 'claude-code' }) });

    await session.startPlanning(`${GOAL} ${cue({ turnsFrom: before })}`, ['claude-code']);
    await session.continueConversation('Large files, yes.');
    await session.continueConversation('Let me think about errors.');
    expect(session.planState?.decisionRecord).toHaveLength(4);
    expect(await session.compactConversation()).toMatchObject({ summary: WHERE });
    await session.continueConversation(`Report errors with line numbers. ${cue({ turnsFrom: after })}`);

    const lines = said(log);
    expect(lines.filter((l) => l.tool === 'record').map((l) => l.reply?.isError)).toEqual([false, false]);
    expect(session.planState?.decisionRecord?.find((entry) => entry.id === 'D2')?.retired).toMatchObject({ reason: 'the release is out' });
    // The cleanup's turn has no other job: every other tool of Ordewell's is refused in it.
    expect(lines.find((l) => l.tool === 'task_query')?.reply).toMatchObject({ isError: true, text: expect.stringContaining('only cleans up the decision record') });
    const first = lines.find((l) => l.prompt !== undefined)!.sessionId;
    expectSeeded(lines.find((l) => l.prompt !== undefined && l.sessionId !== first)?.prompt);
  }, patient(60_000));

  it('on Copilot CLI, over ACP', async () => {
    const state = tempDir();
    const log = join(state, 'said.jsonl');
    restores.push(setEnv({ PATH: pathWithFake(FAKE_ACP, 'copilot', process.env.PATH), FAKE_ACP_LOG: log }));
    const cue = (spec: unknown) => `<fake-acp>${JSON.stringify(spec)}</fake-acp>`;
    const turns = [{ role: 'planner' }, { role: 'planner' }, { role: 'planner', calls: [['record', CLEANED]] }, { role: 'planner', text: `<conversation_summary>${WHERE}</conversation_summary>` }];
    const session = makeSession({ workspaceRoot: () => state, config: fakeConfig({ aiProvider: 'copilot-cli', enabledRunners: ['copilot-cli'] }) });

    await session.startPlanning(`${GOAL} ${cue({ role: 'planner', calls: [['record', RECORDED]], turns })}`, ['copilot-cli']);
    await session.continueConversation('Large files, yes.');
    await session.continueConversation('Let me think about errors.');
    expect(session.planState?.decisionRecord).toHaveLength(4);
    expect(await session.compactConversation()).toMatchObject({ summary: WHERE });
    await session.continueConversation(`Report errors with line numbers. ${cue({ role: 'planner' })}`);

    const lines = said(log);
    expect(lines.filter((l) => l.tool === 'record').map((l) => l.reply?.isError)).toEqual([false, false]);
    expect(session.planState?.decisionRecord?.find((entry) => entry.id === 'D2')?.retired).toMatchObject({ reason: 'the release is out' });
    const first = lines.find((l) => l.prompt !== undefined)!.sessionId;
    expectSeeded(lines.find((l) => l.prompt !== undefined && l.sessionId !== first)?.prompt);
  }, patient(60_000));
});

describe('a planner whose own agent compacts its context', () => {
  const cue = (spec: unknown) => `<fake-claude>${JSON.stringify(spec)}</fake-claude>`;
  function claude() {
    const state = tempDir();
    const log = join(state, 'said.jsonl');
    restores.push(setEnv({ PATH: pathWithFake(FAKE_CLAUDE, 'claude', process.env.PATH), FAKE_CLAUDE_STATE: state, FAKE_CLAUDE_LOG: log }));
    const turns = (...entries: unknown[]) => {
      const file = join(state, 'turns.json');
      writeFileSync(file, JSON.stringify(entries));
      return cue({ turnsFrom: file });
    };
    return { log, turns, session: makeSession({ workspaceRoot: () => state, config: fakeConfig({ aiProvider: 'claude-code' }) }) };
  }

  it('is told the decision record on its next Ordewell answer in that turn, and not again', async () => {
    const { log, turns, session } = claude();

    await session.startPlanning(`${GOAL} ${turns([['record', RECORDED], ['Compact', {}], ['task_query', { catalog: true }], ['task_query', { catalog: true }]], [])}`, ['claude-code']);
    await session.continueConversation('And now?');

    const lines = said(log);
    const [first, second] = lines.filter((l) => l.tool === 'task_query').map((l) => l.reply!);
    expect(first).toMatchObject({ isError: false, text: expect.stringContaining(`- C1: "${CONSTRAINT}"`) });
    expect(second.text).not.toContain('<decision_record>');
    expect(lines.filter((l) => l.prompt !== undefined).at(-1)!.prompt).not.toContain('<decision_record>');
  }, patient(60_000));

  it('is replayed no more of a long transcript than one message can carry, in the user\'s words where it was cut', async () => {
    const { log, turns, session } = claude();
    const at = '2026-10-25T09:00:00Z';
    session.loadPlan({
      ...createEmptyPlan(),
      conversationHistory: Array.from({ length: 200 }, (_, i) => [{ role: 'user' as const, content: `Question ${i}`, timestamp: at }, { role: 'assistant' as const, content: 'a'.repeat(8_000), timestamp: at }]).flat(),
    }, GOAL, testWorkspace, { persist: false });

    await session.continueConversation(`Go on. ${turns([])}`);

    const prompt = said(log).find((l) => l.prompt !== undefined)!.prompt!;
    expect(prompt.length).toBeLessThan(260_000);
    expect(prompt).toMatch(/Ordewell left \d+ earlier messages out here/);
    expect(prompt).toContain('User: Question 100');
    expect(prompt).toContain('User: Question 199');
  }, patient(60_000));
});
