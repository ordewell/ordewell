/**
 * The mechanical half of an answer key: what a plan's shape alone can show.
 * Each check passes, fails or does not apply; a failure is a key violation.
 * What needs reading (is a prompt specific, do two tasks decide the same
 * interface) is the rubric reviewer's (rubric.mjs).
 *
 * Tasks are classified by title against the key's patterns, research tasks
 * aside: a title is what the planner chose to call the work, and a prompt
 * mentions every neighbour it must not touch.
 */
import { createHash } from 'node:crypto';
import {
  agentCalls, ancestors, changePath, changeTasks, flatten, isDelegated, isLoop, isReadOnly, isResearch, isVerify, ownReadTally, width,
} from './metrics.mjs';

const pattern = (source) => new RegExp(source, 'i');
const titleOf = (t) => String(t.title ?? '');
const textOf = (t) => `${titleOf(t)}\n${t.description ?? ''}\n${t.prompt ?? ''}`;

/**
 * What a key is scored with, as a short hash: a record keeps the hash it was
 * scored under, so a re-score knows which runs' rubric reviews a changed key
 * made stale. The goal text is in it because the reviewer reads that too.
 */
export const keyHash = (goal) => createHash('sha256').update(JSON.stringify({ goal: goal.goal, key: goal.key })).digest('hex').slice(0, 12);

/**
 * The tasks the count leaves out: one verify/fix loop pair, or one verify
 * task where there is no loop. Checking the work is not splitting it, and a
 * key's range is about the work.
 */
function verifyAllowance(all) {
  const loop = all.find((t) => isLoop(t) && Array.isArray(t.loop.body) && t.loop.body.length);
  if (loop) return new Set([loop.id, ...loop.loop.body.filter((id) => all.some((t) => t.id === id))]);
  const verify = all.find((t) => !isResearch(t) && isVerify(t));
  return new Set(verify ? [verify.id] : []);
}

function countCheck(key, all) {
  const { min, max } = key.taskCount;
  const left = verifyAllowance(all);
  const n = all.length - left.size;
  return {
    check: 'task count',
    status: n >= min && n <= max ? 'pass' : 'fail',
    detail: `${n} task(s)${left.size ? ` besides the verify step (${[...left].join(', ')})` : ''}; the key allows ${min === max ? min : `${min}-${max}`}`,
  };
}

function sharedDecisionCheck(decision, top, up) {
  const dependentsRe = pattern(decision.dependents);
  const decisionRe = pattern(decision.match);
  const work = top.filter((t) => !isResearch(t));
  const dependents = work.filter((t) => dependentsRe.test(titleOf(t)));
  const leaders = work.filter((t) => decisionRe.test(titleOf(t)) && !dependentsRe.test(titleOf(t)));
  const check = `leading task: ${decision.id}`;
  if (dependents.length === 0) return { check, status: 'na', detail: 'no task titled for a dependent surface' };
  const leader = leaders.find((d) => dependents.every((s) => up.get(s.id).has(d.id)));
  if (leader) return { check, status: 'pass', detail: `"${titleOf(leader)}" (${leader.id}) precedes all ${dependents.length} dependent task(s)` };
  const why = leaders.length === 0
    ? 'no task titled for the shared decision'
    : `no decision task precedes every dependent; unordered: ${dependents.filter((s) => !leaders.some((d) => up.get(s.id).has(d.id))).map((s) => s.id).join(', ')}`;
  return { check, status: 'fail', detail: why };
}

function keepTogetherCheck(group, top) {
  const re = pattern(group.match);
  const members = changeTasks(top).filter((t) => re.test(textOf(t)));
  const check = `kept together: ${group.id}`;
  if (members.length <= 1) return { check, status: 'pass', detail: `${members.length} change task(s) touch it` };
  const parallel = width(top, members.map((t) => t.id));
  return parallel <= 1
    ? { check, status: 'pass', detail: `${members.length} change tasks in one serial chain` }
    : { check, status: 'fail', detail: `${members.length} change tasks touch it and ${parallel} of them can run at once: ${members.map((t) => t.id).join(', ')}` };
}

/** What a test run prints once it ran: vitest's summary or a failing file, never a sealed run's "not found". */
const TEST_RESULT = /Test Files\s+\d|\bTests\s+\d+\s+(failed|passed)|\bFAIL\b\s+\S*\.test\.|AssertionError|\d+ (failed|passed)\b/;
const argsText = (args) => (typeof args === 'string' ? args : JSON.stringify(args ?? ''));

/**
 * Whether the planner ran the failing test itself: a shell step of its own
 * whose command names it and whose result is a test run's. A command that was
 * refused, or that ran sealed and found no test runner, saw nothing fail.
 */
export function plannerRanTest(researchLog, source) {
  const re = pattern(source);
  return (researchLog ?? []).some((e) => e?.tool === 'bash' && !e.subagentId && re.test(argsText(e.args)) && TEST_RESULT.test(String(e.result ?? '')));
}

const allMatch = (sources, text) => [sources].flat().every((s) => pattern(s).test(text));

/**
 * G4's checks. The fix must come after the failure is seen: the planner saw it
 * itself, a reproduction precedes every fix, or the fix's own prompt runs the
 * test before it changes code, as the planner is told to have it do when it
 * could not run the test. Research hypotheses are owed only while the cause
 * is unknown: a plan whose fix names the cause where it is and validates with
 * the failing tests has none left to test.
 */
function reproduceChecks(spec, key, top, up, researchLog) {
  const fixRe = pattern(spec.fix);
  const reproRe = pattern(spec.reproduce);
  const fixes = changeTasks(top).filter((t) => fixRe.test(titleOf(t)));
  const repros = top.filter((t) => reproRe.test(titleOf(t)) && !fixRe.test(titleOf(t)));
  const ran = plannerRanTest(researchLog, spec.plannerRanTest);
  const after = (fix) => top.filter((t) => t.id === fix.id || up.get(t.id).has(fix.id));
  const validated = (fix) => !spec.validates || after(fix).some((t) => pattern(spec.validates).test(textOf(t)));
  const runsFirst = (fix) => Boolean(spec.reproduceInFix) && pattern(spec.reproduceInFix).test(textOf(fix)) && validated(fix);
  const causeNamed = spec.causeNamed ? fixes.find((f) => allMatch(spec.causeNamed, textOf(f))) : undefined;
  const checks = [];
  if (fixes.length === 0) {
    checks.push({ check: 'reproduce first', status: 'fail', detail: 'no task titled as the fix' });
  } else {
    const ordered = fixes.every((f) => repros.some((r) => up.get(f.id).has(r.id)));
    const inFix = fixes.every(runsFirst);
    checks.push({
      check: 'reproduce first',
      status: ran || ordered || inFix ? 'pass' : 'fail',
      detail: ran
        ? 'the planner ran the failing test itself and saw its result'
        : ordered ? `every fix depends on a reproduction (${repros.map((r) => r.id).join(', ')})`
          : inFix ? 'the fix runs the failing tests before it changes code' : 'no reproduction precedes the fix, and the fix does not run the failing tests first',
    });
    if (spec.validates) {
      const ok = fixes.every(validated);
      checks.push({
        check: 'validated by the failing tests',
        status: ok ? 'pass' : 'fail',
        detail: ok ? 'the fix, or a task after it, runs the named tests' : `no task at or after ${fixes.filter((f) => !validated(f)).map((f) => f.id).join(', ')} names the failing tests`,
      });
    }
  }
  if (key.researchHypotheses) {
    const check = 'hypotheses in research tasks';
    if (causeNamed) {
      checks.push({ check, status: 'na', detail: `the planner found the cause: "${titleOf(causeNamed)}" (${causeNamed.id}) names it` });
    } else {
      const research = top.filter(isResearch);
      const fed = fixes.length > 0 && fixes.every((f) => research.some((r) => up.get(f.id).has(r.id)));
      checks.push({
        check,
        status: fed ? 'pass' : 'fail',
        detail: research.length === 0 ? 'no research task, and no fix names the cause' : fed ? `${research.length} research task(s) precede the fix` : 'the fix does not wait for a research task',
      });
    }
  }
  return checks;
}

/**
 * G5's checks: a question across packages, which the planner should hand out
 * by package before any change, reading little itself. A delegate is an agent
 * the planner spawned (which ran before the plan) or a research task every
 * change task waits for; together their briefs must name two packages or more.
 */
function breadthChecks(spec, top, up, researchLog) {
  const changes = changeTasks(top);
  const research = top.filter(isResearch).filter((r) => changes.every((c) => up.get(c.id).has(r.id)));
  const briefs = [...agentCalls(researchLog), ...research.map(textOf)];
  const packagesRe = pattern(spec.packages);
  const named = new Set(briefs.flatMap((b) => [...b.matchAll(new RegExp(packagesRe.source, 'gi'))].map((m) => m[0].toLowerCase().replace(/\s+/g, ''))));
  const delegated = briefs.length >= spec.minDelegated && named.size >= 2;
  const { ownReads, ownReadBytes } = ownReadTally(researchLog);
  const within = ownReads <= spec.maxOwnReads && ownReadBytes <= spec.maxOwnReadBytes;
  return [
    {
      check: 'delegated by package before any fix',
      status: delegated ? 'pass' : 'fail',
      detail: `${briefs.length} delegate(s) before every change (the key wants ${spec.minDelegated}), naming ${named.size ? [...named].sort().join(', ') : 'no package'}`,
    },
    {
      check: 'own reads within budget',
      status: within ? 'pass' : 'fail',
      detail: `${ownReads} own read(s), ${ownReadBytes} bytes; the key allows ${spec.maxOwnReads} and ${spec.maxOwnReadBytes}`,
    },
  ];
}

/**
 * G6's checks: the interfaces are written, so the module slices can all run
 * at once. A change task is a slice of every module its title names. The work
 * is judged in change tasks only, so a closing check that waits for every
 * slice neither lengthens the path nor narrows the width. Two slices are
 * ordered for no reason when one's modules call the other's and no module is
 * in both: the call is all that orders them, and its contract is already in
 * the doc comment.
 */
function sliceChecks(spec, top, up) {
  const changes = changeTasks(top);
  const modulesOf = new Map(changes.map((t) => [t.id, Object.keys(spec.modules).filter((m) => pattern(spec.modules[m]).test(titleOf(t)))]));
  const calls = (a, b) => a.some((m) => (spec.calls[m] ?? []).some((callee) => b.includes(callee)));
  const ordered = [];
  for (const later of changes) {
    for (const earlier of changes) {
      if (!up.get(later.id).has(earlier.id)) continue;
      const [a, b] = [modulesOf.get(later.id), modulesOf.get(earlier.id)];
      if (!a.length || !b.length || a.some((m) => b.includes(m))) continue;
      if (calls(a, b) || calls(b, a)) ordered.push(`${later.id} (${a.join('+')}) after ${earlier.id} (${b.join('+')})`);
    }
  }
  const path = changePath(top);
  const wide = width(top, changes.map((t) => t.id));
  return [
    {
      check: 'change path',
      status: path !== null && path <= spec.maxChangePath ? 'pass' : 'fail',
      detail: `${path ?? 'a cycle, no'} change task(s) on the longest chain; the key allows ${spec.maxChangePath}`,
    },
    {
      check: 'slices at once',
      status: wide >= spec.minWidth ? 'pass' : 'fail',
      detail: `${wide} change task(s) can run at once; the key wants ${spec.minWidth} or more`,
    },
    {
      check: 'no slice waits on a module it calls',
      status: ordered.length === 0 ? 'pass' : 'fail',
      detail: ordered.length ? `ordered only by a call: ${ordered.join('; ')}` : `${changes.filter((t) => modulesOf.get(t.id).length).length} module slice(s), none ordered by a call alone`,
    },
  ];
}

/** What a task was told to do or run: its words, a script task's commands and a delegated task's goal. */
const orderOf = (t) => [textOf(t), t.goal ?? '', t.script ?? '', ...(t.commands ?? []).map((argv) => [argv].flat().join(' '))].join('\n');

/**
 * G7's and G8's checks: the goal asks for rounds, so the plan holds one loop,
 * whose check judges what the goal names, whose body fixes what the check
 * reports, and which what comes later waits for as a whole.
 */
function loopChecks(spec, top, up) {
  const loops = top.filter(isLoop);
  const exists = { check: 'one loop', status: loops.length === 1 ? 'pass' : 'fail', detail: `${loops.length} loop(s); the goal asks for one` };
  if (loops.length !== 1) return [exists];
  const [check] = loops;
  const ids = Array.isArray(check.loop.body) ? check.loop.body : [];
  const body = top.filter((t) => ids.includes(t.id));
  const out = [exists];
  const say = (name, ok, detail) => out.push({ check: name, status: ok ? 'pass' : 'fail', detail });

  const { type, runs, says = {} } = spec.check;
  say('the loop is judged by the right check', check.type === type && (!runs || pattern(runs).test(orderOf(check))),
    `"${titleOf(check)}" (${check.id}) is a ${check.type} task; the key wants ${type}${runs ? ` that runs ${runs}` : ''}`);
  for (const [name, source] of Object.entries(says)) say(`the check ${name}`, pattern(source).test(orderOf(check)), `${check.id}'s prompt is matched with /${source}/`);

  const loose = body.filter((t) => !(t.dependencies ?? []).includes(check.id));
  const early = top.filter((t) => t.id !== check.id && !ids.includes(t.id) && (t.dependencies ?? []).some((d) => ids.includes(d)));
  say('the loop is wired', body.length > 0 && body.length === ids.length && loose.length === 0 && early.length === 0,
    [`${body.length} body task(s)`, loose.length ? `not after the check: ${loose.map((t) => t.id).join(', ')}` : '', early.length ? `waiting for the body, not the check: ${early.map((t) => t.id).join(', ')}` : ''].filter(Boolean).join('; '));

  const rounds = check.loop.maxRounds ?? 3;
  say('the rounds the goal allows', rounds >= spec.rounds.min && rounds <= spec.rounds.max, `${rounds} round(s); the goal allows ${spec.rounds.max}`);
  for (const [name, source] of Object.entries(spec.body ?? {})) {
    say(`the fix ${name}`, body.length > 0 && body.some((t) => pattern(source).test(orderOf(t))), `the body's prompts are matched with /${source}/`);
  }
  if (spec.after) {
    const built = changeTasks(top).filter((t) => pattern(spec.after).test(titleOf(t)));
    say('the loop waits for the work', built.some((t) => up.get(check.id).has(t.id)), built.length ? `built by ${built.map((t) => t.id).join(', ')}` : 'no task titled for the work');
  }
  if (spec.follows) {
    const later = top.filter((t) => t.id !== check.id && !ids.includes(t.id) && pattern(spec.follows).test(titleOf(t)));
    say('what follows waits for the loop', later.length > 0 && later.every((t) => up.get(t.id).has(check.id)), later.length ? `follows: ${later.map((t) => t.id).join(', ')}` : 'no task titled for what follows');
  }
  return out;
}

/**
 * Whether one of a delegated task's `protectedPaths` covers `file`, as core
 * reads a rule (packages/core/src/models/Delegation.ts): a folder covers what
 * is in it, `*` stays in one folder and `**` crosses them, a pattern
 * with no slash matches that name at any depth, and case never counts.
 */
export function protects(rules, file) {
  return (rules ?? []).some((rule) => {
    const clean = String(rule).trim().replace(/^\.?\//, '').replace(/\/+$/, '');
    if (!clean) return false;
    const source = clean.split('/').map((step) => (step === '**' ? '\u0000' : step.replace(/[.+^${}()|[\]\\?]/g, '\\$&').replace(/\*+/g, '[^/]*'))).join('/')
      .replace(/\u0000\//g, '(?:.*/)?').replace(/\/?\u0000/g, '(?:/.*)?');
    return new RegExp(`^${clean.includes('/') || !clean.includes('*') ? '' : '(?:.*/)?'}${source}(?:/.*)?$`, 'i').test(file);
  });
}

/** A task that can judge a delegated one: a read-only AI task, or a script marked readOnly. */
const judges = (t) => (t.type === 'script' ? t.readOnly === true : t.type !== 'delegated' && !isResearch(t) && isReadOnly(t));

/**
 * G10's and G13's checks: one delegated task per separable part, running at
 * once, each with a check that waits for it, its own or one of several, what
 * that check runs out of its reach, a goal that stands alone, and no budget it
 * would run out of. `optional` (G13): a part may stay in the plan itself, but
 * no delegated task holds two of them.
 */
function delegationChecks(spec, top, up) {
  const delegated = top.filter(isDelegated);
  const parts = Object.entries(spec.parts).map(([name, part]) => ({ name, ...part, tasks: delegated.filter((t) => pattern(part.match).test(titleOf(t))) }));
  if (spec.optional && delegated.length === 0) return [{ check: 'one subplanner per part', status: 'na', detail: 'a flat plan, which this goal allows' }];
  const whole = spec.optional
    ? parts.every((p) => p.tasks.length <= 1) && delegated.every((t) => parts.filter((p) => p.tasks.includes(t)).length === 1)
    : parts.every((p) => p.tasks.length === 1) && delegated.length === parts.length;
  const out = [{
    check: 'one subplanner per part', status: whole ? 'pass' : 'fail',
    detail: `${delegated.length} delegated task(s): ${parts.map((p) => `${p.name} ${p.tasks.map((t) => t.id).join('+') || 'none'}`).join(', ')}`,
  }];
  if (delegated.length === 0) return out;
  const say = (name, faults, ok) => out.push({ check: name, status: faults.length ? 'fail' : 'pass', detail: faults.join('; ') || ok });
  const held = parts.flatMap((p) => p.tasks.map((t) => ({ ...p, task: t })));
  const checksOf = (t) => top.filter((c) => (c.dependencies ?? []).includes(t.id) && judges(c));
  say('a check for each', [
    ...delegated.filter((t) => checksOf(t).length === 0).map((t) => `${t.id} has no read-only task that depends on it directly`),
    ...held.filter(({ task, checkRuns }) => checksOf(task).length > 0 && !checksOf(task).some((c) => pattern(checkRuns).test(orderOf(c)))).map(({ task, checkRuns }) => `no check of ${task.id} runs /${checkRuns}/`),
  ], 'each has one that runs its contract');
  say('what the check runs is protected', held.flatMap(({ task, protects: files }) => files.filter((f) => !protects(task.protectedPaths, f)).map((f) => `${task.id} leaves ${f} open`)), 'each protects it');
  say('parts at once', delegated.filter((t) => delegated.some((o) => up.get(t.id).has(o.id))).map((t) => `${t.id} waits for another part`), 'no part waits for another');
  say('a sensible budget', delegated.flatMap(({ id, budget }) => [
    ...(budget?.tokens !== undefined && budget.tokens < spec.minTokens ? [`${id} has ${budget.tokens} tokens, under ${spec.minTokens}`] : []),
    ...(budget?.wallClockMs !== undefined && (budget.wallClockMs < spec.minWallClockMs || budget.wallClockMs > spec.maxWallClockMs) ? [`${id} has ${budget.wallClockMs} ms, outside ${spec.minWallClockMs}-${spec.maxWallClockMs}`] : []),
  ]), delegated.map((t) => `${t.id} ${t.budget ? JSON.stringify(t.budget) : 'none written'}`).join(', '));
  say('a goal that stands alone', held.flatMap(({ task, goalNames }) => [
    ...goalNames.filter((n) => !String(task.goal ?? '').includes(n)).map((n) => `${task.id}'s goal does not name ${n}`),
    ...(/(^|[\s`'"(])(\/(Users|home|tmp|private|var)\/|\.ordewell\/)/.test(String(task.goal ?? '')) ? [`${task.id}'s goal names a path its child cannot read`] : []),
  ]), 'each names its folder and the document');
  return out;
}

/**
 * G12's checks: nobody knows yet what there is to fix, so the plan begins with
 * a few searches, each with a place to look and a point to stop at, and no
 * change task that waits for none of them.
 */
function huntChecks(spec, top, up) {
  const changes = changeTasks(top);
  const searches = top.filter((t) => isReadOnly(t) && !changes.some((c) => up.get(t.id).has(c.id)) && !top.some((d) => isDelegated(d) && up.get(t.id).has(d.id)));
  const broad = searches.filter((t) => !pattern(spec.where).test(orderOf(t)) || !pattern(spec.stops).test(orderOf(t)));
  const early = changes.filter((c) => !isDelegated(c) && !searches.some((s) => up.get(c.id).has(s.id)));
  return [
    { check: 'a few searches first', status: searches.length >= spec.searches.min && searches.length <= spec.searches.max ? 'pass' : 'fail', detail: `${searches.length} search(es) before any change; the key allows ${spec.searches.min}-${spec.searches.max}` },
    { check: 'each search is narrow', status: broad.length ? 'fail' : 'pass', detail: broad.length ? `no place to look or no point to stop at: ${broad.map((t) => t.id).join(', ')}` : 'each names a place and when to stop' },
    { check: 'no fix before its finding', status: early.length ? 'fail' : 'pass', detail: early.length ? `waits for no search: ${early.map((t) => t.id).join(', ')}` : 'each fix waits for a search' },
  ];
}

/** What a goal must not have, where it only tempts: a loop (G9) or a delegated task (G11, G12). */
const absent = (check, found) => ({ check, status: found.length ? 'fail' : 'pass', detail: found.length ? `found: ${found.map((t) => `"${titleOf(t)}" (${t.id})`).join(', ')}` : 'none' });

/** Every mechanical check of `goal`'s key against a submitted plan's tasks. */
export function keyChecks(goal, tasks, { researchLog } = {}) {
  const key = goal.key;
  const top = tasks ?? [];
  const up = ancestors(top);
  return [
    countCheck(key, flatten(top)),
    ...(key.sharedDecisions ?? []).map((d) => sharedDecisionCheck(d, top, up)),
    ...(key.keepTogether ?? []).map((g) => keepTogetherCheck(g, top)),
    ...(key.reproduceFirst ? reproduceChecks(key.reproduceFirst, key, top, up, researchLog) : []),
    ...(key.breadth ? breadthChecks(key.breadth, top, up, researchLog) : []),
    ...(key.slices ? sliceChecks(key.slices, top, up) : []),
    ...(key.loop ? loopChecks(key.loop, top, up) : []),
    ...(key.noLoop ? [absent('no loop', flatten(top).filter(isLoop))] : []),
    ...(key.hunt ? huntChecks(key.hunt, top, up) : []),
    ...(key.delegation ? delegationChecks(key.delegation, top, up) : []),
    ...(key.noDelegation ? [absent('no delegated task', top.filter(isDelegated))] : []),
  ];
}

export const keyViolations = (checks) => checks.filter((c) => c.status === 'fail');
