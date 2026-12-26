/*
 * What binds the plans below, end to end on real repositories (ADR-0057 R12):
 * the user's own words and a planner's pins reach every running and later
 * planner under them once, word for word, and wake none of them.
 */

// Helpers: delegatedTaskKit.ts

import { describe, it, expect, afterEach, vi } from 'vitest';
import { LeaseHost } from '../sessionLease';
import { RUN_SETTINGS_DEFAULTS } from '../SettingsService';
import type { IAiService } from '../AiService';
import { createTask } from '../../models/Task';
import { fakeConfig, FakeRunnerSession, patient, removeDir } from '../../testing';
import { saveSession } from '../../utils/sessionStore';
import { openTaskLog } from '../../utils/taskLogStore';
import { closeSessions, fakeFs, makeSession, NOT_YET, scriptedPlanner, type PlannerTurn as Turn } from './sessionTestKit';
import { heldTasks as askingTasks } from './childNavigationKit';
import { roots, repo, isolation, planOf, delegated, check, heldTasks, SUBMIT, childTask, statusOf, DONE } from './delegatedTaskKit';

afterEach(async () => {
  await closeSessions();
  while (roots.length) await removeDir(roots.pop()!);
});

const quiet = () => ({ signal: new AbortController().signal });
const WORDS = 'Never touch the public API of the billing module, not even to rename a field.';

const subtree = (id: string, tokens: number, order = 1) => ({ id, order, title: `Subtree ${id}`, description: id, type: 'delegated', goal: `Do ${id}`, budget: { tokens }, protectedPaths: ['tests/'], sliceType: 'AFK', dependencies: [] });
const checkOf = (id: string, of: string, order = 2) => ({ id, order, title: `Check ${of}`, description: 'check', type: 'ai', prompt: 'read it', readOnly: true, sliceType: 'AFK', autonomy: 'AFK', dependencies: [of] });

const record = (text: string, said: string[]): Turn => async (tools) => {
  const reply = await tools.record!({ entries: [{ kind: 'constraint', text }] } as never, quiet());
  if (reply.isError) throw new Error(reply.text);
  said.push(reply.text);
};
const read = (task: string, said: string[]): Turn => async (tools) => {
  said.push((await tools.readTask!({ task } as never, quiet())).text);
};
const times = (texts: readonly string[], words: string) => texts.join('\n').split(words).length - 1;

/** A root whose planner is scripted too, over children scripted by their task's id. */
function threeLevels(rootTurns: Turn[], planners: Record<string, ReturnType<typeof scriptedPlanner>>, runner: ReturnType<typeof heldTasks>['runner']) {
  const root = repo();
  const above = scriptedPlanner(rootTurns);
  const parent = makeSession({
    runner, isolation: isolation(), workspaceRoot: () => root, saveSession, openTaskLog, leaseHost: new LeaseHost(), sessionId: 'session-root',
    aiService: { reset: vi.fn(), ...above.service } as unknown as IAiService,
    config: fakeConfig({ maxParallelSessions: 4 }),
    settings: () => ({ run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off', delegationTokens: 50_000_000, delegationDepth: 3 } }),
    delegationOffered: true,
    childDeps: (task) => ({ aiService: { reset: vi.fn(), ...planners[task.id].service } as unknown as IAiService, fsAdapter: { ...fakeFs(), getWorkspaceRoot: () => root } }),
  });
  parent.loadPlan({ ...planOf([delegated({ budget: { tokens: 20_000_000 } }), check()]), runners: ['claude-code'] }, 'the root goal', root, { sessionId: 'session-root' });
  return { root, parent, above };
}

describe('a constraint the user states while three levels run (ADR-0057 R12)', () => {
  it('reaches each planner below once, in the user\'s words, with no wake-up, and the sender sees who has it', async () => {
    const held = heldTasks({ a: ['a.txt'], b: ['b.txt'] }, ['a']);
    const planners = {
      d: scriptedPlanner([SUBMIT([subtree('e', 10_000_000), checkOf('f', 'e')]), DONE]),
      e: scriptedPlanner([SUBMIT([childTask('a', 1), childTask('b', 2, ['a'])]), DONE]),
    };
    const said: string[] = [];
    const { parent } = threeLevels([record(WORDS, said), read('board', said), read('board:root:E1', said)], planners, held.runner);

    await parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(held.runner.spawned).toContain('a'), { timeout: 60_000 });
    await parent.continueConversation(`One more thing. ${WORDS}`);

    // Nobody is woken for it, and the sender is told whom it still has to reach.
    expect(planners.d.asked).toHaveLength(1);
    expect(planners.e.asked).toHaveLength(1);
    expect(said[0]).toContain('board:root:E1');
    await parent.continueConversation('Who has read it?');
    await parent.continueConversation('And whole?');
    expect(said[2]).toContain('Not told yet: root/1, root/1/1');

    held.release('a');
    await vi.waitFor(() => expect(statusOf(parent, 'c')).toBe('completed'), { timeout: 90_000 });

    const prompts = Object.fromEntries((held.runner.spawn as ReturnType<typeof vi.fn>).mock.calls.map(([opts]) => [opts.taskId, opts.prompt as string]));
    // `b` started before its planner had heard it, so it was told itself; `a` ran before the user spoke.
    expect(prompts.a).not.toContain(WORDS);
    expect(times([prompts.b], WORDS)).toBe(1);
    for (const planner of [planners.d, planners.e]) {
      expect(times(planner.asked, WORDS)).toBe(1);
      expect(planner.asked[1]).toMatch(/user/i);
    }
    // Its subplanner is told what ran without it, and not what was told.
    expect(planners.e.asked[1]).toMatch(/started before[^\n]*#1 "Write a"/);
    expect(planners.e.asked[1]).not.toMatch(/started before[^\n]*"Write b"/);
    parent.destroy();
  }, patient(120_000));
});

describe('a pin lifted while a plan told it runs (ADR-0057 R12)', () => {
  it('reaches that plan with its next turn, marked a planner\'s with its reason before, and no later task', async () => {
    const RULE = 'Delete no temporary folder';
    const said: string[] = [];
    const post = (entry: object): Turn => async (tools) => { said.push((await tools.post!(entry as never, quiet())).text); };
    const held = heldTasks({ a: ['a.txt'], b: ['b.txt'] }, ['a']);
    const d = scriptedPlanner([SUBMIT([childTask('a', 1), childTask('b', 2, ['a'])]), DONE]);
    const { parent } = threeLevels([
      post({ type: 'pin', title: RULE, why: 'Others keep work there.' }),
      post({ type: 'lift', title: 'That work is in.', replaces: 'board:root:E1' }),
    ], { d }, held.runner);
    await parent.continueConversation('Mind the temporary folders.');
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(held.runner.spawned).toContain('a'), { timeout: 60_000 });
    expect(d.asked[0]).toContain(`by planner root: "${RULE}" Why: "Others keep work there."`);

    await parent.continueConversation('They may go now.');
    expect(said[1]).toContain('Running now: root/1.');
    expect(d.asked).toHaveLength(1);
    held.release('a');
    await vi.waitFor(() => expect(statusOf(parent, 'c')).toBe('completed'), { timeout: 90_000 });

    expect(d.asked[1]).toContain('board:root:E1 binds you no more, lifted by planner root: "That work is in."');
    const prompts = Object.fromEntries((held.runner.spawn as ReturnType<typeof vi.fn>).mock.calls.map(([opts]) => [opts.taskId, opts.prompt as string]));
    expect(prompts.a).toContain(`by planner root: "${RULE}" Why: "Others keep work there."`);
    expect(prompts.b).not.toContain(RULE);
    parent.destroy();
  }, patient(120_000));
});

describe('what a planner has not read when it reports (ADR-0057 R12)', () => {
  it('is told it in place of its done being taken, and once', async () => {
    const said: string[] = [];
    const answers: string[] = [];
    let state: () => Promise<unknown> = async () => undefined;
    const d = scriptedPlanner([
      SUBMIT([childTask('a', 1)]),
      async (tools) => {
        // It comes while the subplanner is in its turn, past the last thing that turn was told.
        await state();
        for (let i = 0; i < 2; i += 1) answers.push((await tools.taskComplete!({ status: 'done', summary: 'Written.', commit: { subject: 'Write a' } }, quiet())).text);
      },
    ]);
    const { parent } = threeLevels([record(WORDS, said)], { d }, heldTasks({ a: ['a.txt'] }, []).runner);
    state = () => parent.continueConversation(WORDS);
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(statusOf(parent, 'c')).toBe('completed'), { timeout: 90_000 });
    expect(answers[0]).toMatch(/^Not done yet: this came from above/);
    expect(times(answers, WORDS)).toBe(1);
    expect(answers[1]).toContain('Recorded');
    parent.destroy();
  }, patient(120_000));
});

describe('what the reporting turn itself was told', () => {
  it('does not refuse that turn\'s done', async () => {
    const said: string[] = [];
    const answers: string[] = [];
    const held = heldTasks({ a: ['a.txt'] }, ['a']);
    const d = scriptedPlanner([
      SUBMIT([childTask('a', 1)]),
      async (tools) => {
        const { text, isError } = await tools.taskComplete!({ status: 'done', summary: 'Written.', commit: { subject: 'Write a' } }, quiet());
        answers.push(text);
        // A wake can come before the run has settled, on a slow machine: only a refusal for news is one here.
        return isError && !text.includes('from above') ? NOT_YET : undefined;
      },
    ]);
    const { parent } = threeLevels([record(WORDS, said)], { d }, held.runner);
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(held.runner.spawned).toContain('a'), { timeout: 60_000 });
    await parent.continueConversation(WORDS);
    held.release('a');
    await vi.waitFor(() => expect(statusOf(parent, 'c')).toBe('completed'), { timeout: 60_000 });
    expect(times(d.asked, WORDS)).toBe(1);
    expect(answers.join('\n')).not.toContain(WORDS);
    parent.destroy();
  }, patient(120_000));
});

describe('what a child plan is started on (ADR-0057 R12)', () => {
  it('holds its goal once, what the user said before it started, and what the tasks before it handed over, which it can read', async () => {
    const said: string[] = [];
    const reads: string[] = [];
    const d = scriptedPlanner([
      async (tools, text) => {
        reads.push((await tools.readTask!({ task: 'above:#1' } as never, quiet())).text, (await tools.readTask!({ task: 'above:#3' } as never, quiet())).text);
        await SUBMIT([childTask('a', 1)])(tools, text);
      },
      DONE,
    ]);
    const { parent } = threeLevels([record(WORDS, said)], { d }, heldTasks({ first: ['first.txt'], a: ['a.txt'] }, []).runner);
    const first = createTask({ id: 'first', order: 1, title: 'Settle the interface', prompt: 'settle it' });
    parent.loadPlan({ ...planOf([first, delegated({ order: 2, dependencies: ['first'], budget: { tokens: 20_000_000 } }), check({ order: 3 })]), runners: ['claude-code'] }, 'the root goal', parent.workspaceRoot, { sessionId: 'session-root' });
    await parent.continueConversation(WORDS);
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(statusOf(parent, 'c')).toBe('completed'), { timeout: 90_000 });

    const opening = d.requests[0];
    expect(opening.goal).toBe('Write a and b');
    expect(opening.initialMessage).not.toContain('Write a and b');
    expect(times(d.asked, WORDS)).toBe(1);
    expect(opening.initialMessage).toMatch(/Task above:1: Settle the interface[^]*Handoff from #above:1/);
    expect(opening.subplanner).toMatchObject({ wallClockMs: expect.any(Number) });
    expect(opening.subplanner!.budgetTokens).toBeGreaterThan(10_000_000);
    expect(reads[0]).toContain('Done.');
    expect(reads[1]).toMatch(/may read/);
    parent.destroy();
  }, patient(120_000));

  it('takes no word of the plan above for the user\'s', async () => {
    const replies: string[] = [];
    const d = scriptedPlanner([async (tools, text) => {
      replies.push((await tools.record!({ entries: [{ kind: 'constraint', text: 'Write a and b' }] } as never, quiet())).text);
      await SUBMIT([childTask('a', 1)])(tools, text);
    }, DONE]);
    const { parent } = threeLevels([], { d }, heldTasks({ a: ['a.txt'] }, []).runner);
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(replies).toHaveLength(1), { timeout: 60_000 });
    expect(replies[0]).toMatch(/that plan's words: record a decision/);
    parent.destroy();
  }, patient(120_000));
});

describe('a child plan parked at its question', () => {
  it('hears a message with the question still open, and its edited goal with its next turn; its carved budget is not edited', async () => {
    const d = scriptedPlanner([
      async (tools) => { await tools.checkpoint!({ question: 'May I?' }, quiet()); },
      async () => undefined,
      SUBMIT([childTask('a', 1)]),
      DONE,
    ]);
    const edits: string[] = [];
    const edit = (changes: object): Turn => async (tools) => { edits.push((await tools.editPlan!({ ops: [{ op: 'update', taskId: 'd', changes }] } as never, quiet())).text); };
    const { parent } = threeLevels([edit({ budget: { tokens: 3_000_000 } }), edit({ goal: 'Write a alone' })], { d }, heldTasks({ a: ['a.txt'] }, []).runner);
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe('awaiting_user'), { timeout: 60_000 });
    await expect(parent.continueConversation('Give it less.')).resolves.toBeTruthy();
    expect(edits[0]).toMatch(/was given its \\"budget\\" as it started[^]*raiseTokens/);
    await parent.continueConversation('Only a, then.');
    expect(d.asked).toHaveLength(1);

    const sent = await parent.execute({ command: 'message_task', task: 'd', text: 'Look at the README first.' }, { kind: 'user' });
    expect(sent).toMatchObject({ ok: true, message: expect.stringContaining('question still waits') });
    await vi.waitFor(() => expect(d.asked).toHaveLength(2), { timeout: 30_000 });
    expect(d.asked[1]).toContain('Look at the README first.');
    expect(statusOf(parent, 'd')).toBe('awaiting_user');

    expect((await parent.execute({ command: 'answer_checkpoint', task: 'd', answer: 'approve' }, { kind: 'user' })).ok).toBe(true);
    await vi.waitFor(() => expect(statusOf(parent, 'c')).toBe('completed'), { timeout: 90_000 });
    expect(times(d.asked, 'Write a alone')).toBe(1);
    expect(d.asked[1]).toContain('The plan above changed your goal');
    parent.destroy();
  }, patient(120_000));
});

/** An edit_plan call, as a planner makes it. */
const EDIT = (ops: unknown[], replies: string[] = []): Turn => async (tools) => {
  const reply = await tools.editPlan!({ ops } as never, quiet());
  replies.push(reply.text);
  if (reply.isError) throw new Error(reply.text);
};

describe('what a subplanner plans in a turn a run update opened (ADR-0056 M7)', () => {
  const added = { op: 'add', task: childTask('b', 2) };

  it('starts by itself, as its prompt says, once its run has ended', async () => {
    const replies: string[] = [];
    const d = scriptedPlanner([SUBMIT([childTask('a', 1)]), EDIT([added], replies), DONE]);
    const held = heldTasks({ a: ['a.txt'] }, []);
    const { parent } = threeLevels([], { d }, held.runner);
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(statusOf(parent, 'c')).toBe('completed'), { timeout: 60_000 });
    expect(held.runner.spawned).toHaveLength(3);
    expect(d.asked).toHaveLength(3);
    expect(replies[0]).toContain('starts as your turn ends');
    parent.destroy();
  }, patient(120_000));

  it('starts without what had failed, also in a turn no run update opened', async () => {
    // The wake-up for the failure does nothing, so the next turn is the reminder's.
    const d = scriptedPlanner([SUBMIT([childTask('a', 1)]), async () => undefined, EDIT([added])]);
    const held = heldTasks(new Proxy({}, { get: () => ['b.txt'] }), []);
    const failing: typeof held.runner = {
      ...held.runner,
      spawn: vi.fn(async (opts) => {
        if (opts.taskId !== 'a') return held.runner.spawn(opts);
        held.runner.spawned.push('a');
        const session = new FakeRunnerSession(`s-a-${held.runner.spawned.length}`, 'a');
        setTimeout(() => session.reportComplete({ status: 'failed', summary: 'No.', reason: 'No.' }), 5);
        return session;
      }),
    };
    const { parent } = threeLevels([], { d }, failing);
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(d.asked.length).toBeGreaterThan(3), { timeout: 60_000 });
    expect(d.asked[2]).toContain('no `task_complete` call');
    expect(held.runner.spawned).toHaveLength(2);
    expect(held.runner.spawned.filter((id) => id === 'a')).toHaveLength(1);
    parent.destroy();
  }, patient(120_000));

  it('starts by itself after a research report too', async () => {
    const d = scriptedPlanner([SUBMIT([{ ...childTask('r', 1), readOnly: true, research: true }]), EDIT([{ op: 'add', task: childTask('a', 2) }]), DONE]);
    // An added task has an id of Ordewell's, so every task writes.
    const held = heldTasks(new Proxy({}, { get: () => ['a.txt'] }), []);
    const { parent } = threeLevels([], { d }, held.runner);
    parent.loadPlan({ ...planOf([delegated({ grants: ['research'], budget: { tokens: 20_000_000 } }), check()]), runners: ['claude-code'] }, 'the root goal', parent.workspaceRoot, { sessionId: 'session-root' });
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(statusOf(parent, 'c')).toBe('completed'), { timeout: 60_000 });
    expect(held.runner.spawned).toHaveLength(3);
    expect(d.asked).toHaveLength(3);
    parent.destroy();
  }, patient(120_000));
});

describe('a child plan stopped and continued after its goal was edited', () => {
  it('is told the goal as it is now, once', async () => {
    const edits: string[] = [];
    const d = scriptedPlanner([SUBMIT([childTask('a', 1)]), DONE]);
    const held = heldTasks({ a: ['a.txt'] }, ['a']);
    const { parent } = threeLevels([async (tools) => { edits.push((await tools.editPlan!({ ops: [{ op: 'update', taskId: 'd', changes: { goal: 'Write a, in French' } }] } as never, quiet())).text); }], { d }, held.runner);
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(held.runner.spawned).toEqual(['a']), { timeout: 60_000 });
    parent.stopExecution();
    await parent.stopSubtree();
    await parent.continueConversation('In French.');
    expect(edits[0]).toContain('"ok":true');
    const went = await parent.execute({ command: 'retry_task', task: 'd', from: 'session', message: 'go on' }, { kind: 'user' });
    expect(went.message).toMatch(/^Continu/);
    await vi.waitFor(() => expect(d.asked.length).toBeGreaterThan(1), { timeout: 30_000 });
    expect(d.asked[1]).toContain('changed your goal. Whole, it is now:\nWrite a, in French');
    parent.destroy();
  }, patient(120_000));
});

describe('a person who speaks to a child plan itself (ADR-0055 D20)', () => {
  it('is the one whose words it may record as a constraint, which then binds the plans below it', async () => {
    const said: string[] = [];
    const held = heldTasks({ a: ['a.txt'] }, ['a']);
    const planners = {
      d: scriptedPlanner([SUBMIT([subtree('e', 10_000_000), checkOf('f', 'e')]), record(WORDS, said), DONE]),
      e: scriptedPlanner([SUBMIT([childTask('a', 1)]), DONE]),
    };
    const { parent } = threeLevels([], planners, held.runner);
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(held.runner.spawned).toEqual(['a']), { timeout: 60_000 });
    const [entry] = await parent.children.list();
    expect((await parent.children.find(entry.sessionId))!.message(WORDS)).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(said).toHaveLength(1), { timeout: 30_000 });
    expect(said[0]).toContain('Running now: root/1/1');
    held.release('a');
    await vi.waitFor(() => expect(statusOf(parent, 'c')).toBe('completed'), { timeout: 60_000 });
    expect(times(planners.e.asked, WORDS)).toBe(1);
    expect(planners.e.asked[1]).toContain('the user, to root/1:');
    parent.destroy();
  }, patient(120_000));
});

describe('what a person says below, as the plan above reads it (ADR-0055 D20, ADR-0057 R12)', () => {
  const HEARD = `a person wrote to its subplanner: "${WORDS}"`;
  const tried = (said: string[]): Turn => async (tools) => {
    const reply = await tools.record!({ entries: [{ kind: 'constraint', text: WORDS }] } as never, quiet());
    said.push(`${reply.isError ? 'refused' : 'taken'}: ${reply.text}`);
  };

  it('is told it once as news, is no word of its own user, and goes down to no plan from there', async () => {
    const said: string[] = [];
    const held = heldTasks({ a: ['a.txt'], b: ['b.txt'] }, ['a']);
    const planners = {
      d: scriptedPlanner([SUBMIT([subtree('e', 10_000_000), checkOf('f', 'e')]), tried(said), DONE]),
      e: scriptedPlanner([SUBMIT([childTask('a', 1), childTask('b', 2, ['a'])]), async () => undefined, DONE]),
    };
    const { parent, above } = threeLevels([tried(said), read('board', said)], planners, held.runner);
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(held.runner.spawned).toEqual(['a']), { timeout: 60_000 });
    const below = async (node: string) => (await parent.children.find((await parent.children.list()).find((entry) => entry.node === node)!.sessionId))!;

    // To the plan two levels down: the one over it hears, and the root does not.
    expect((await below('root/1/1')).message(WORDS)).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(planners.e.asked).toHaveLength(2), { timeout: 30_000 });
    expect(planners.d.asked).toHaveLength(1);
    expect((await parent.execute({ command: 'message_task', task: 'd', text: 'How is it going?' }, { kind: 'user' })).ok).toBe(true);
    await vi.waitFor(() => expect(said).toHaveLength(1), { timeout: 30_000 });
    expect(planners.d.asked[1]).toContain(`plan 1/1 below: ${HEARD}`);
    expect(said[0]).toMatch(/^refused: [^]*not in any of their messages/);

    // To the plan below the root, whose words the root's own user never wrote to it.
    expect((await below('root/1')).message(WORDS)).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(planners.d.asked).toHaveLength(3), { timeout: 30_000 });
    expect(above.asked).toHaveLength(0);
    await parent.continueConversation('How is it going?');
    await parent.continueConversation('What is pinned?');
    expect(above.asked[0]).toContain(`plan 1 below: ${HEARD}`);
    expect(times(above.asked, WORDS)).toBe(1);
    expect(said[1]).toMatch(/^refused: [^]*not in any of their messages/);
    expect(said[2]).not.toContain(WORDS);

    held.release('a');
    await vi.waitFor(() => expect(statusOf(parent, 'c')).toBe('completed'), { timeout: 90_000 });
    // Each plan read what was said to it, and one line of what was said to the plan below it: nothing came back down.
    expect(times(planners.e.asked, WORDS)).toBe(1);
    expect(times(planners.d.asked, WORDS)).toBe(2);
    const prompts = (held.runner.spawn as ReturnType<typeof vi.fn>).mock.calls.map(([opts]) => opts.prompt as string);
    expect(times(prompts, WORDS)).toBe(0);
    parent.destroy();
  }, patient(120_000));

  it('hears once of an answer a person gave, and neither it nor the plan that asked is asked again', async () => {
    const QUESTION = 'May I drop the users table?';
    const held = askingTasks(['a']);
    const planners = {
      d: scriptedPlanner([SUBMIT([subtree('e', 10_000_000), checkOf('f', 'e')]), async () => undefined, DONE]),
      e: scriptedPlanner([SUBMIT([childTask('a', 1)]), async () => undefined, DONE]),
    };
    const { parent, above } = threeLevels([], planners, held.runner);
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(held.sessions.has('a')).toBe(true), { timeout: 60_000 });
    const answer = held.sessions.get('a')!.callCheckpoint(QUESTION);
    await vi.waitFor(() => expect(parent.escalations().map(({ task }) => task?.ref)).toEqual(['1/1:#1']), { timeout: 60_000 });
    const [wait] = parent.escalations();
    expect(await parent.answerEscalation(wait.id, 'reject', 'Archive it first.')).toMatchObject({ ok: true });
    await expect(answer).resolves.toMatchObject({ kind: 'rejected', reason: 'Archive it first.' });
    expect(parent.escalations()).toEqual([]);

    expect((await parent.execute({ command: 'message_task', task: 'd', text: 'How is it going?' }, { kind: 'user' })).ok).toBe(true);
    await vi.waitFor(() => expect(planners.d.asked).toHaveLength(2), { timeout: 30_000 });
    expect(planners.d.asked[1]).toMatch(/plan 1\/1 below: a person rejected what its task #1 "Write a" asked: "Archive it first\."/);
    await parent.continueConversation('How is it going?');
    held.release('a');
    await vi.waitFor(() => expect(statusOf(parent, 'c')).toBe('completed'), { timeout: 90_000 });

    expect(times(planners.d.asked, 'Archive it first.')).toBe(1);
    expect(times(planners.e.asked, 'Archive it first.')).toBe(1);
    expect(times(planners.e.asked, QUESTION)).toBe(1);
    expect(times(planners.d.asked, QUESTION)).toBe(0);
    expect(times(above.asked, 'Archive it first.') + times(above.asked, QUESTION)).toBe(0);
    parent.destroy();
  }, patient(120_000));
});

describe('what goes down a tree and what comes up it, in one child plan (ADR-0057 R4, R12, ADR-0055 D20)', () => {
  const PIN = 'Dates are stored in UTC.';
  const CONTRACT = 'The users API returns a page.';

  it('tells each side what it owes the other once, and starts no task a plan above stopped', async () => {
    const said: string[] = [];
    const posted: string[] = [];
    const post = async (tools: Parameters<Turn>[0], entry: object) => { posted.push((await tools.post!(entry as never, quiet())).text); };
    const d = scriptedPlanner([
      async (tools, text) => {
        await SUBMIT([childTask('a', 1), childTask('b', 2)])(tools, text);
        await post(tools, { type: 'contract', key: 'users-api', title: CONTRACT });
        await post(tools, { type: 'pin', title: PIN, why: 'So.' });
      },
      EDIT([{ op: 'add', task: childTask('n', 3) }]),
      EDIT([{ op: 'remove', taskId: 'b' }]),
      DONE,
    ]);
    // An added task has an id of Ordewell's, so every task writes.
    const held = heldTasks(new Proxy({}, { get: () => ['a.txt'] }), ['a', 'b']);
    const { parent, above } = threeLevels([record(WORDS, said), read('board:root/1:E1', said)], { d }, held.runner);
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect([...held.runner.spawned].sort()).toEqual(['a', 'b']), { timeout: 60_000 });
    await vi.waitFor(() => expect(posted).toHaveLength(2), { timeout: 30_000 });
    // A pin binds what is below its author, and is no news to the plan above; a contract is.
    expect(posted[0]).toContain('The plan above reads its title');
    expect(posted[1]).toContain('Each plan and task that starts below is told it.');

    await parent.continueConversation(WORDS);
    await parent.continueConversation('What did it promise?');
    expect(times(above.asked, CONTRACT)).toBe(1);
    expect(times(above.asked, PIN)).toBe(0);
    expect(said[1]).toContain(CONTRACT);

    expect(await parent.execute({ command: 'stop_task', task: '1:#2' }, { kind: 'supervisor', level: 'act' })).toMatchObject({ ok: true });
    expect(d.asked).toHaveLength(1);
    held.release('a');
    await vi.waitFor(() => expect(statusOf(parent, 'c')).toBe('completed'), { timeout: 90_000 });

    // Both ride on the turn the run opens by itself, neither against the other, and what that turn adds starts with the stopped task left alone.
    expect(d.asked[1]).toContain('A plan above stopped #2 "Write b"');
    expect(d.asked[1]).toMatch(/"Write b" \(pending\)[^\n]*no reason to start it again/);
    expect(d.asked[1]).toContain(WORDS);
    expect(times(d.asked, WORDS)).toBe(1);
    expect(times(d.asked, 'A plan above stopped')).toBe(1);
    expect(held.runner.spawned.filter((id) => id === 'b')).toHaveLength(1);
    expect(held.runner.spawned).toHaveLength(4);
    parent.destroy();
  }, patient(120_000));
});
