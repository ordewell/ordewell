import { describe, it, expect, vi } from 'vitest';
import {
  repairLoop, classifyPlannerReply, generatePlanWithRepair,
  reEmitPlanPrompt, reEmitTaskOpsPrompt, taskOpsRejectedPrompt,
  truncatedPlanReEmitPrompt, TRUNCATED_PLAN_REPAIR_INSTRUCTION, JSON_REPAIR_INSTRUCTION,
} from '../PlanRepair';
import { PlanParseError } from '../JsonExtractor';
import type { RunnerId } from '../../models/Task';

const RUNNERS: RunnerId[] = ['claude-code'];

const PLAN_JSON = JSON.stringify({
  tasks: [{
    id: 't1', order: 1, title: 'Add widget', description: 'Adds the widget module',
    type: 'ai', dependencies: [], prompt: 'Create src/widget.ts',
    assignedRunner: 'claude-code', sliceType: 'AFK', autonomy: 'AFK', subtasks: [],
  }],
});

describe('repairLoop', () => {
  it('returns the settled value without resending when the first reply interprets clean', async () => {
    const resend = vi.fn();
    const result = await repairLoop<string, number>({
      first: () => 'ok',
      resend,
      interpret: (r) => ({ done: r.length }),
      maxRepairs: 2,
      onExhausted: () => { throw new Error('unreachable'); },
    });
    expect(result).toBe(2);
    expect(resend).not.toHaveBeenCalled();
  });

  it('resends the corrective prompt on retry verdicts and settles on the fixed reply', async () => {
    const resend = vi.fn().mockResolvedValue('fixed');
    const result = await repairLoop<string, string>({
      first: () => 'broken',
      resend,
      interpret: (r) => r === 'fixed'
        ? { done: r }
        : { retry: { errors: ['bad'], corrective: 'fix it' } },
      maxRepairs: 2,
      onExhausted: () => { throw new Error('unreachable'); },
    });
    expect(result).toBe('fixed');
    expect(resend).toHaveBeenCalledTimes(1);
    expect(resend).toHaveBeenCalledWith('fix it');
  });

  it('stops at maxRepairs and hands the last reply + errors to onExhausted', async () => {
    const resend = vi.fn().mockResolvedValue('still broken');
    const onExhausted = vi.fn().mockReturnValue('fallback');
    const result = await repairLoop<string, string>({
      first: () => 'broken',
      resend,
      interpret: () => ({ retry: { errors: ['nope'], corrective: 'again' } }),
      maxRepairs: 2,
      onExhausted,
    });
    expect(result).toBe('fallback');
    expect(resend).toHaveBeenCalledTimes(2); // N repairs = N+1 attempts
    expect(onExhausted).toHaveBeenCalledWith({ reply: 'still broken', errors: ['nope'], cause: undefined });
  });

  it('lets onExhausted throw', async () => {
    await expect(repairLoop<string, never>({
      first: () => 'broken',
      resend: async () => 'broken',
      interpret: () => ({ retry: { errors: ['e'], corrective: 'c', cause: new Error('root cause') } }),
      maxRepairs: 0,
      onExhausted: ({ cause }) => { throw cause; },
    })).rejects.toThrow('root cause');
  });

  it('propagates non-retryable throws from interpret immediately', async () => {
    const resend = vi.fn();
    await expect(repairLoop<string, never>({
      first: () => 'reply',
      resend,
      interpret: () => { throw new Error('transport died'); },
      maxRepairs: 2,
      onExhausted: () => { throw new Error('unreachable'); },
    })).rejects.toThrow('transport died');
    expect(resend).not.toHaveBeenCalled();
  });
});

describe('classifyPlannerReply', () => {
  const opts = { runners: RUNNERS };

  it('classifies a valid plan, tolerating a prose preamble', () => {
    const reply = classifyPlannerReply(`Here is the plan:\n${PLAN_JSON}`, opts);
    expect(reply.kind).toBe('plan');
    if (reply.kind === 'plan') expect(reply.tasks).toHaveLength(1);
  });

  it.each(['The panel is now 5" wide.', 'Der Bereich „Einstellungen" kommt zuerst.', 'Each value ends with a `"`.'])('reads the object after a quote the prose never closes: %s', (prose) => {
    const fence = '```';
    const prompt = `Run this:\n${fence}sh\nnpm test\n${fence}`;
    const plan = PLAN_JSON.replace('"Create src/widget.ts"', JSON.stringify(prompt));
    const reply = classifyPlannerReply(`${prose}\n\n${fence}json\n${plan}\n${fence}`, opts);
    expect(reply.kind === 'plan' && reply.tasks.map((t) => t.prompt)).toEqual([prompt]);

    expect(classifyPlannerReply(`${prose} {"taskOps":[{"op":"remove","taskId":"#2"}]}`, opts).kind).toBe('task_ops');

    const cut = classifyPlannerReply(`${prose}\n${plan.slice(0, -20)}`, opts);
    expect(cut.kind === 'broken_plan' && cut.error.truncated).toBe(true);
  });

  it('classifies a valid taskOps object, checked before the plan key', () => {
    const reply = classifyPlannerReply('{"taskOps":[{"op":"remove","taskId":"#2"}]}', opts);
    expect(reply.kind).toBe('task_ops');
    if (reply.kind === 'task_ops') expect(reply.ops).toEqual([{ op: 'remove', taskId: '#2' }]);
  });

  it('flags a botched plan attempt (validation failure) as broken_plan', () => {
    const reply = classifyPlannerReply('{"tasks":[{"title":"missing everything"}]}', opts);
    expect(reply.kind).toBe('broken_plan');
    if (reply.kind === 'broken_plan') expect(reply.error).toBeInstanceOf(PlanParseError);
  });

  it('flags a truncated plan emission as broken_plan, with the truncated flag set', () => {
    const reply = classifyPlannerReply(PLAN_JSON.slice(0, PLAN_JSON.length - 20), opts);
    expect(reply.kind).toBe('broken_plan');
    if (reply.kind === 'broken_plan') expect(reply.error.truncated).toBe(true);
  });

  it('does not set the truncated flag on a balanced-but-invalid plan', () => {
    const reply = classifyPlannerReply('{"tasks":[{"title":"missing everything"}]}', opts);
    expect(reply.kind).toBe('broken_plan');
    if (reply.kind === 'broken_plan') expect(reply.error.truncated).toBe(false);
  });

  it('flags a malformed ops object as broken_task_ops', () => {
    const reply = classifyPlannerReply('{"taskOps":[{"update":"missing op field"}]}', opts);
    expect(reply.kind).toBe('broken_task_ops');
  });

  it('a malformed ops reply that also carries a plan falls through to the plan check', () => {
    const reply = classifyPlannerReply(`{"taskOps":"not an array"}\n${PLAN_JSON}`, opts);
    expect(reply.kind).toBe('plan');
  });

  it('treats prose that merely mentions the envelope keys as prose', () => {
    expect(classifyPlannerReply('The plan will list its "tasks" once you confirm.', opts).kind).toBe('prose');
    expect(classifyPlannerReply('I can edit tasks via "taskOps" whenever you like.', opts).kind).toBe('prose');
    expect(classifyPlannerReply('Write the "{" yourself, 5" wide: then I list the "tasks".', opts).kind).toBe('prose');
  });

  it('does not read a snippet the prose quotes as the plan', () => {
    const snippets = ['A reply starts with "{"tasks":[" and goes on.', 'For example "{"tasks": []}" is empty.'];
    for (const snippet of snippets) {
      expect(classifyPlannerReply(snippet, opts).kind).toBe('prose');
      expect(classifyPlannerReply(`${snippet}\n\n${PLAN_JSON}`, opts).kind).toBe('plan');
    }
  });

  it('treats plain conversation as prose', () => {
    expect(classifyPlannerReply('Which database do you want to use?', opts).kind).toBe('prose');
  });

  it('classifies a taskQuery read as its own kind', () => {
    const reply = classifyPlannerReply('{"taskQuery":{"tasks":["#3"]}}', opts);
    expect(reply.kind).toBe('task_query');
    if (reply.kind === 'task_query') expect(reply.query.tasks).toEqual(['#3']);
  });

  it('carries the field selector and the catalog flag through', () => {
    const reply = classifyPlannerReply('{"taskQuery":{"tasks":["t1","#2"],"fields":["prompt"],"catalog":true}}', opts);
    expect(reply.kind).toBe('task_query');
    if (reply.kind !== 'task_query') return;
    expect(reply.query.tasks).toEqual(['t1', '#2']);
    expect(reply.query.fields).toEqual(['prompt']);
    expect(reply.query.catalog).toBe(true);
  });

  it('accepts a catalog-only read, which names no task at all', () => {
    const reply = classifyPlannerReply('{"taskQuery":{"catalog":true}}', opts);
    expect(reply.kind).toBe('task_query');
    if (reply.kind === 'task_query') expect(reply.query.tasks).toEqual([]);
  });

  it('flags a malformed read as broken_task_query', () => {
    expect(classifyPlannerReply('{"taskQuery":{"fields":["nonesuch"]}}', opts).kind).toBe('broken_task_query');
    expect(classifyPlannerReply('{"taskQuery":{}}', opts).kind).toBe('broken_task_query');
  });

  it('treats prose that merely mentions the read envelope as prose', () => {
    expect(classifyPlannerReply('I can read a task with "taskQuery" if you want.', opts).kind).toBe('prose');
  });
});

describe('generatePlanWithRepair truncation corrective', () => {
  it('sends the output-limit corrective, not the generic one, when the reply was cut off', async () => {
    const truncated = PLAN_JSON.slice(0, PLAN_JSON.length - 20);
    const generate = vi.fn()
      .mockResolvedValueOnce(truncated)
      .mockResolvedValueOnce(PLAN_JSON);
    const tasks = await generatePlanWithRepair(generate, RUNNERS);
    expect(tasks).toHaveLength(1);
    expect(generate).toHaveBeenLastCalledWith(TRUNCATED_PLAN_REPAIR_INSTRUCTION);
  });

  it('keeps the generic corrective for JSON that genuinely did not parse', async () => {
    const generate = vi.fn()
      .mockResolvedValueOnce('{"tasks":[{"title": not-a-value}]}')
      .mockResolvedValueOnce(PLAN_JSON);
    await generatePlanWithRepair(generate, RUNNERS);
    expect(generate).toHaveBeenLastCalledWith(JSON_REPAIR_INSTRUCTION);
  });

  // The JSON parsed; a shape rule rejected it. "could not be parsed as JSON" is
  // false here, and the model answered it by re-sending the same object, so the
  // repair never converged.
  it('names the broken rule when complete JSON is rejected on shape, not parsing', async () => {
    const generate = vi.fn()
      .mockResolvedValueOnce('{"tasks":[{"id":"x","order":1,"title":"NoSlice","description":"d","type":"ai","dependencies":[],"subtasks":[]}]}')
      .mockResolvedValueOnce(PLAN_JSON);
    await generatePlanWithRepair(generate, RUNNERS);
    const corrective = generate.mock.calls.at(-1)?.[0] as string;
    expect(corrective).not.toBe(JSON_REPAIR_INSTRUCTION);
    expect(corrective).toContain('missing sliceType');
    expect(corrective).toContain('NoSlice');
  });
});

describe('corrective prompts', () => {
  it('name the envelope the model must re-emit', () => {
    expect(reEmitPlanPrompt('bad')).toContain('{"tasks":[...]}');
    expect(reEmitTaskOpsPrompt('bad')).toContain('{"taskOps":[...]}');
    expect(taskOpsRejectedPrompt(['e1'])).toContain('{"taskOps":[...]}');
  });

  it('truncatedPlanReEmitPrompt only claims a trim when one happened', () => {
    expect(truncatedPlanReEmitPrompt(true)).toContain('trimmed');
    expect(truncatedPlanReEmitPrompt(false)).not.toContain('trimmed');
    expect(truncatedPlanReEmitPrompt(false)).toContain('{"tasks":[...]}');
  });

  it('taskOpsRejectedPrompt lists every validation error', () => {
    const prompt = taskOpsRejectedPrompt(['cycle detected', 'unknown task']);
    expect(prompt).toContain('- cycle detected');
    expect(prompt).toContain('- unknown task');
  });
});

// A dependency written as another task's id, spelled the way the model remembers it.
const task = (id: string, title: string, dependencies: string[] = [], extra: Record<string, unknown> = {}) => ({
  id, order: 1, title, description: `${title} body`, type: 'ai', dependencies, prompt: `Do ${title}`,
  assignedRunner: 'claude-code', sliceType: 'AFK', autonomy: 'AFK', subtasks: [], ...extra,
});
const planOf = (...tasks: unknown[]) => JSON.stringify({ tasks });

describe('a dependency naming an id no task has', () => {
  it('is resolved to the one task it obviously means, and the note says so', async () => {
    const generate = vi.fn().mockResolvedValueOnce(planOf(task('task-1', 'Core'), task('task-2', 'Utils', ['task-01'])));
    const notes: string[] = [];
    const tasks = await generatePlanWithRepair(generate, RUNNERS, 2, undefined, false, (line) => notes.push(line));
    expect(generate).toHaveBeenCalledTimes(1);
    expect(tasks.find((t) => t.id === 'task-2')?.dependencies).toEqual(['task-1']);
    expect(notes).toEqual(['dependency "task-01" of "Utils" read as "task-1" ("Core")']);
  });
});

describe('dependency ids read as the task they mean', () => {
  const resolved = async (written: string, ...others: unknown[]) => {
    const generate = vi.fn().mockResolvedValueOnce(planOf(task('task-1', 'Core api'), ...others, task('task-9', 'Last', [written])));
    const tasks = await generatePlanWithRepair(generate, RUNNERS);
    expect(generate).toHaveBeenCalledTimes(1);
    return tasks.find((t) => t.id === 'task-9')?.dependencies;
  };

  it.each([
    ['TASK-1', 'letter case'],
    ['  task-1 ', 'surrounding spaces'],
    ['#task-1', 'a "#" prefix'],
    ['Task 1', 'a "task " prefix'],
    ['task-001', 'leading zeros'],
    ['#01', 'a "#" prefix and leading zeros on a bare number'],
    ['core API', 'the task\'s title'],
  ])('%s (%s)', async (written) => {
    expect(await resolved(written)).toEqual(['task-1']);
  });

  // The validator keeps an id as written, spaces and all: a dependency spelled the same names it.
  it('leaves a dependency on an id with surrounding spaces as written', async () => {
    const generate = vi.fn().mockResolvedValue(planOf(task('task-1 ', 'Core'), task('task-2', 'Utils', ['task-1 '])));
    const notes: string[] = [];
    const tasks = await generatePlanWithRepair(generate, RUNNERS, 2, undefined, false, (l) => notes.push(l));
    expect(generate).toHaveBeenCalledTimes(1);
    expect(tasks.map((t) => [t.id, t.dependencies])).toEqual([['task-1 ', []], ['task-2', ['task-1 ']]]);
    expect(notes).toEqual([]);
  });

  it('reads a dependency as an id with surrounding spaces exactly as the plan writes that id', async () => {
    const generate = vi.fn().mockResolvedValue(planOf(task(' task-1', 'Core'), task('task-2', 'Utils', ['TASK-01'])));
    const tasks = await generatePlanWithRepair(generate, RUNNERS);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(tasks[1].dependencies).toEqual([' task-1']);
  });

  it('keeps a dependency once when it and the id it is read as both name the same task', async () => {
    const generate = vi.fn().mockResolvedValueOnce(planOf(task('task-1', 'Core'), task('task-2', 'Utils', ['task-1', 'Task-01'])));
    const tasks = await generatePlanWithRepair(generate, RUNNERS);
    expect(tasks[1].dependencies).toEqual(['task-1']);
  });

  it('resolves a subtask\'s dependency among the plan\'s ids', async () => {
    const generate = vi.fn().mockResolvedValueOnce(planOf(
      task('task-1', 'Core'),
      task('task-2', 'Utils', [], { subtasks: [task('task-2a', 'Part', ['TASK-01'])] }),
    ));
    const tasks = await generatePlanWithRepair(generate, RUNNERS);
    expect(tasks[1].subtasks?.[0].dependencies).toEqual(['task-1']);
  });

  // "1" is two tasks' number once the prefix and padding are set aside: wiring work to either is a guess.
  it('never guesses between two tasks the written id could mean', async () => {
    const generate = vi.fn()
      .mockResolvedValueOnce(planOf(task('task-1', 'A'), task('1', 'B'), task('task-9', 'C', ['#01'])))
      .mockResolvedValueOnce(planOf(task('task-1', 'A'), task('1', 'B'), task('task-9', 'C', ['1'])));
    const notes: string[] = [];
    const tasks = await generatePlanWithRepair(generate, RUNNERS, 2, undefined, false, (l) => notes.push(l));
    expect(generate).toHaveBeenCalledTimes(2);
    expect(notes).toEqual([]);
    expect(tasks.find((t) => t.id === 'task-9')?.dependencies).toEqual(['1']);
  });

  it('never guesses between two tasks sharing a title', async () => {
    const generate = vi.fn().mockResolvedValue(planOf(task('a', 'Same'), task('b', 'same'), task('c', 'C', ['SAME'])));
    await expect(generatePlanWithRepair(generate, RUNNERS)).rejects.toThrow(/Unknown dependency "SAME"/);
  });

  it('leaves a task depending on itself to the validator', async () => {
    const generate = vi.fn().mockResolvedValue(planOf(task('task-1', 'A', ['TASK-01'])));
    await expect(generatePlanWithRepair(generate, RUNNERS)).rejects.toThrow(/Unknown dependency "TASK-01"/);
  });
});

describe('a dependency no reading reaches', () => {
  const bad = planOf(task('task-1', 'Core'), task('task-2', 'Utils'), task('task-3', 'Implement networkx/utils', ['task-7']));

  it('asks the model again with the task, the unknown id and the ids the plan has', async () => {
    const generate = vi.fn()
      .mockResolvedValueOnce(bad)
      .mockResolvedValueOnce(planOf(task('task-1', 'Core'), task('task-3', 'Implement networkx/utils', ['task-1'])));
    const notes: string[] = [];
    const tasks = await generatePlanWithRepair(generate, RUNNERS, 2, undefined, false, (l) => notes.push(l));
    expect(tasks).toHaveLength(2);
    const corrective = generate.mock.calls.at(-1)?.[0] as string;
    expect(corrective).toContain('Implement networkx/utils');
    expect(corrective).toContain('Unknown dependency "task-7"');
    expect(corrective).toContain('"task-1", "task-2", "task-3"');
    expect(notes).toEqual([]);
  });

  it('fails only when the repairs are spent, naming the task, the id and the nearest valid ids', async () => {
    const generate = vi.fn().mockResolvedValue(bad);
    const err = await generatePlanWithRepair(generate, RUNNERS).catch((e: unknown) => e);
    expect(generate).toHaveBeenCalledTimes(2);
    expect(err).toBeInstanceOf(PlanParseError);
    const message = (err as Error).message;
    expect(message).toContain('Task "Implement networkx/utils"');
    expect(message).toContain('Unknown dependency "task-7"');
    expect(message).toMatch(/nearest valid ids: "task-1" \(Core\), "task-2" \(Utils\)\. /);
  });

  // Following that hint would write a dependency on itself, which the validator refuses, and spend the one repair.
  it('never offers the task its own id as a nearest one', async () => {
    const generate = vi.fn().mockResolvedValue(planOf(task('task-1', 'One'), task('task-10', 'Ten'), task('task-11', 'Eleven', ['task-100'])));
    const err = await generatePlanWithRepair(generate, RUNNERS).catch((e: unknown) => e);
    expect((err as Error).message).toContain('nearest valid ids: "task-10" (Ten), "task-1" (One). ');
  });

  it('offers no empty list of nearest ids when the task\'s own id is the only one the plan has', async () => {
    const generate = vi.fn().mockResolvedValue(planOf(task('task-1', 'Only', ['setup'])));
    const err = await generatePlanWithRepair(generate, RUNNERS).catch((e: unknown) => e);
    const message = (err as Error).message;
    expect(message).toContain('Unknown dependency "setup"');
    expect(message).toContain('no other task to depend on. Every dependency must be exactly the "id" of a task in the plan you write; the plan had: "task-1"');
    expect(message).not.toContain('nearest valid ids');
  });

  it('lists the nearest ids first, not the first ones', async () => {
    const tasks = ['a', 'b', 'c', 'd', 'e'].map((x, i) => task(`step-${x}`, `T${i}`));
    const generate = vi.fn().mockResolvedValue(planOf(...tasks, task('z', 'Z', ['step-e2'])));
    const err = await generatePlanWithRepair(generate, RUNNERS).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/nearest valid ids: "step-e" \(T4\)/);
  });
});

describe('a research reply with a dependency id off by a zero', () => {
  it('is kept as a plan, with the note for the research log', () => {
    const reply = classifyPlannerReply(planOf(task('task-1', 'Core'), task('task-2', 'Utils', ['task-01'])), { runners: RUNNERS });
    expect(reply).toMatchObject({ kind: 'plan', notes: ['dependency "task-01" of "Utils" read as "task-1" ("Core")'] });
  });
});

describe('a long plan\'s unknown dependency', () => {
  it('names the nearest ids and lists a bounded number of the plan\'s ids, not all of them', async () => {
    const tasks = Array.from({ length: 60 }, (_, i) => task(`step-${i + 1}`, `T${i + 1}`));
    const generate = vi.fn().mockResolvedValue(planOf(...tasks, task('z', 'Z', ['stp-3'])));
    const err = await generatePlanWithRepair(generate, RUNNERS).catch((e: unknown) => e);
    const message = (err as Error).message;
    expect(message).toContain('nearest valid ids: "step-3" (T3)');
    expect(message).toContain('"step-40", ...');
    expect(message).not.toContain('"step-41"');
  });
});
