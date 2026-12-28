import { describe, it, expect } from 'vitest';
import { PLANNER_TOOLS, READ_ONLY_TASK_TOOLS, TASK_TOOLS, plannerToolSet, taskToolSet, toolListing, type McpTool } from '../tools';

/**
 * What each role's tool list costs before its first word: a runner is sent
 * every tool's description, schema and annotations, on every attempt, and a
 * planner on every turn it takes. `toolListing` is what `tools/list` answers
 * with, so this counts what is sent. Each ceiling sits just above today's size,
 * so a tool that grows (or a new one) fails here and has to be argued for:
 * raise the ceiling in the same change, and say what the text buys.
 */
function sentSize(tools: readonly McpTool<never>[]): number {
  return JSON.stringify(toolListing(tools)).length;
}

describe('the tool list a runner is actually sent', () => {
  // Every ceiling came down once schemas stopped carrying what only repeats a check, and each limit and field was described once (3,600 to 4,900 characters a planner, 1,400 to 1,500 a task). The notes below say what each older text bought, in the sizes of its day.
  it.each([
    // `record` is in every planner's list (ADR-0067): the decision record a checkpoint seeds the next context with.
    // Every planner's `submit_plan` lists its task's fields from one table (`TaskSpec`): an id or ref may be a number, as a text reply's always could, and the top-level `thinkingEffort` the intake reads is named.
    // `stop_task` says a stopped task holds back what depends on it until it is retried or skipped: a supervisor that stopped one and moved on left a run idle for good.
    // `record` states its limits (600 and 400 characters) and that a constraint is the user's exact words, and `run_command` says what Full does, 280 bytes and every planner ceiling raised by exactly that: about 48 recorded `record` calls were refused on one of those rules.
    // `task_output`'s `kinds` names the `verdict` entry a reload settles a task by (ADR-0081): 10 bytes, raised by exactly that here and for a delegating planner.
    // It names the `reported` entry too, a `task_complete` report written as accepted (ADR-0081): 6 bytes here and 5 for a delegating planner, raised by exactly that.
    // A script task's `outsideCheckout` mark in `submit_plan`'s fields and `run_script`'s input (ADR-0020), 324 bytes (303 to 324 in the lists below), every planner ceiling raised by exactly that: a sleep and a poll script held two merge gates for over a day.
    // A change task's `repos` in `submit_plan`'s fields (ADR-0014, v0.17.0), 178 bytes, every planner ceiling raised by exactly that: in a repo group a list narrows what a change task writes, and the field is how the planner declares one.
    // A task's `attachments` in `submit_plan`'s fields (v0.17.0), 259 bytes, every planner ceiling raised by exactly that: without it no file the user sent reached a task's runner.
    // A task's `replaces` in `submit_plan`'s fields and `edit_plan`'s ops (ADR-0053, #507), 195 bytes, every planner ceiling raised by exactly that: a failed task a replacement had redone stayed in Needs you for the rest of the run.
    // `record` retires entries and merges several, and says what a decision holds and never holds, and `task_query` lists the closed entries (ADR-0067), 720 bytes, every planner ceiling raised by exactly that: nothing could leave a record without a replacement, so a long session's grew to several times its summary and every checkpoint restated it whole.
    // `submit_plan`'s fields say what a script task's values and a loop do, about 230 bytes in every planner's list: a one-shot planner's instructions name neither.
    ['PLANNER_TOOLS', PLANNER_TOOLS, 23_220],
    // `checkpoint` says when to ask, since its description is all some runners read as they choose: a call stops the task and what waits on it.
    // `task_complete` says, where it is filled in, that `blocked` is an outside obstacle and not work left, and where a summary over its limit goes: runners stopped on a large brief, and overran the limit up to five times a run.
    // `wait_for` (ADR-0074), 1,042 bytes and the ceiling raised by exactly that: a task parks on a sibling's work instead of sleeping and polling inside its attempt, which held a slot for over an hour in a recorded run.
    ['TASK_TOOLS', TASK_TOOLS, 8_277],
    // `task_complete` names a summary's target, about 1,100 characters, beside its limit: 48 bytes, and the read-only ceilings raised by exactly that (the others had room). About three in ten first calls were refused a little over the limit, each re-sending the runner's context.
    // A task's `read` takes `whole` (ADR-0047), 87 bytes and every task ceiling raised by exactly that: `read` leaves out what the first message carried, and a runner that no longer holds it needs a way to ask.
    ['READ_ONLY_TASK_TOOLS', READ_ONLY_TASK_TOOLS, 10_037],
    // A board's cost to a runner in a subtree (ADR-0057 R8, R11): `post` and nothing else, `read` taking "board" as it stands.
    ['a task on a board', taskToolSet({ board: true }), 9_167],
    ['a read-only task on a board', taskToolSet({ readOnly: true, board: true }), 10_927],
    // Delegation's cost, past the flat list (ADR-0057 R11): what `submit_plan` adds to take a delegated task, `read`, `post`, and a raise on `answer_checkpoint` (ADR-0056 M5).
    // `retry_task`'s raise (ADR-0056 M5), 214 bytes and both delegating ceilings raised by exactly that: a child that ended for its budget could be given more only by starting over.
    // `post`'s `replaces` (ADR-0057 R12), 96 bytes, the ceiling of each planner with a board raised by exactly that: a correction could only be pinned beside the pin it corrected.
    // A pin's `why` and `lift` (ADR-0057 R10), paid for by shorter words in `post` itself: no ceiling raised.
    ['a delegating planner', plannerToolSet({ delegates: true }), 26_580],
    // A subplanner's `task_complete` and `checkpoint`, with `promote` and `open`, and that its question parks it (ADR-0056 M8), and its board's `read` and `post`.
    ['a subplanner', plannerToolSet({ subplanner: true }), 30_640],
    ['a subplanner that may delegate', plannerToolSet({ delegates: true, subplanner: true }), 32_070],
  ])('keeps %s under its ceiling, counting annotations', (_name, tools, ceiling) => {
    expect(sentSize(tools)).toBeLessThanOrEqual(ceiling);
  });

  const lists: [string, readonly McpTool<never>[]][] = [
    ['a planner that has every tool', plannerToolSet({ delegates: true, subplanner: true, research: true })],
    ['a change task', taskToolSet({ board: true })],
    ['a read-only task', taskToolSet({ readOnly: true, board: true })],
  ];

  it.each(lists)('lists no bound to %s that only repeats what a call is checked for', (_name, tools) => {
    const sent = JSON.stringify(toolListing(tools));
    for (const noise of ['"$schema"', '"propertyNames"', '"minLength":1,', '"minLength":1}', '"exclusiveMinimum"', String(Number.MAX_SAFE_INTEGER)]) expect(sent).not.toContain(noise);
    expect(sent).not.toMatch(/"type":"integer","minimum"/);
  });

  // A list of types is a shape not every provider takes, so a task's tools and an API planner's have never had one.
  it('keeps a reference to a task a choice of two types, not a list of them', () => {
    const task = (tools: readonly McpTool<never>[], name: string) => (toolListing(tools).find((t) => t.name === name)!.inputSchema.properties as Record<string, { anyOf?: unknown }>).task.anyOf;
    for (const [tools, name] of [[TASK_TOOLS, 'read'], [READ_ONLY_TASK_TOOLS, 'read'], [PLANNER_TOOLS, 'task_output']] as const) expect(task(tools, name)).toEqual([{ type: 'string' }, { type: 'integer' }]);
    for (const tools of [taskToolSet({ board: true }), taskToolSet({ readOnly: true, board: true })]) expect(JSON.stringify(toolListing(tools))).not.toContain('"type":[');
  });

  it('still refuses what a listed schema no longer rules out, before the tool runs', async () => {
    const context = { signal: new AbortController().signal };
    const refused = async (tools: readonly McpTool<never>[], name: string, args: unknown) => {
      const reply = await tools.find((t) => t.name === name)!.call({ taskOutput: () => { throw new Error('ran'); }, readTask: () => { throw new Error('ran'); }, editPlan: () => { throw new Error('ran'); } } as never, args, context);
      expect(reply.isError).toBe(true);
      return reply.text;
    };
    expect(await refused(PLANNER_TOOLS, 'task_output', { task: '#1', attempt: 0 })).toContain("'attempt'");
    expect(await refused(PLANNER_TOOLS, 'task_output', { task: '' })).toContain("'task'");
    expect(await refused(PLANNER_TOOLS, 'edit_plan', { ops: [{ op: 'remove', taskId: 1.5 }] })).toContain("'ops[0].taskId'");
    expect(await refused(TASK_TOOLS, 'read', { task: -1 })).toContain("'task'");
  });

  it('says in submit_plan what a script task and a loop do, which a one-shot planner is told nowhere else', () => {
    const submit = JSON.stringify(toolListing(PLANNER_TOOLS.filter((t) => t.name === 'submit_plan')));
    for (const said of ['in order with no shell, stopping at the first that fails', 'ten minutes when left out', 'holds and waits for no merge', 'runs the body with its report, then runs it again', 'The most times this check runs']) expect(submit).toContain(said);
  });

  it('says once in edit_plan how an op names a task', () => {
    const edit = JSON.stringify(toolListing(PLANNER_TOOLS.filter((t) => t.name === 'edit_plan')));
    expect(edit.split('for a subtask')).toHaveLength(2);
  });
});
