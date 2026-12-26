import { isReadOnly } from './TaskEdit';
import { namedFew } from '../models/Board';
import { flattenTasks, flattenTasksWithParents, holdsSettledWork, isSettledTask, keepExecutionState, standsAsItIs, type RunnerId, type Task } from '../models/Task';
import { checksOfBodies } from '../models/Loop';
import { resolveTaskRef } from './TaskRefs';
import { reworded, workOf } from './taskWording';
import { carryPlannedModes, type RunnerModeInfo } from './ModeResolver';
import { validatePlanTasks, type PlanTasksResult } from './PlanValidator';
import { checkPlanInvariants, newBreaches, type IntakeCatalog, type PlanTaskError } from './PlannedTask';
import { replacesRefusals, resolveReplaces } from './Replaces';
import { applyTaskOps, opRefusalText, type ApplyTaskOpsResult, type OpRef, type TaskOp } from './TaskOps';
import { numberTasks, NO_NUMBERS, readsAsNumber, type TaskNumbers } from './TaskNumbers';
import * as PlanGraph from './PlanGraph';
import { resolveAssignments, type AssignmentAdjustment, type AssignmentCatalog } from './TaskAssignment';
import { checkOpSkills, checkPlanSkills, unprovidedSkills, type SkillCheck, type SkillLookup } from './taskSkills';
import { SCRIPT_PAST_THE_RULES, delegatedRequest, delegationStance, mandateRefusalText, missingGrant, narrow, type Grant, type Mandate, type NodeAuthority } from './Mandate';
import { scopeOverlaps } from '../models/Delegation';
import { MIN_DELEGATED_TOKENS, TYPICAL_ATTEMPT_TOKENS, TYPICAL_REVIEW_TOKENS } from './runSettingsDefaults';
import { scriptBodyOf } from '../models/ScriptTask';
import { effectRuleFor, userExcludes, userNames } from './effectAllowlist';
import type { IsolatedExecution } from './plannerModes';
import type { Attachment } from '../models/Attachment';

/**
 * When a planner's change is checked: as the planner submits it, where a
 * whole plan is still its JSON, or as it commits — a tool's call as it
 * answers, a reply's envelope as the reply settles.
 */
export type CheckPhase = 'submit' | 'land';

/**
 * A change the planner makes to the plan: a whole plan, or a batch of task
 * ops. A plan is its JSON as the planner submits it, and the tasks it was
 * accepted as once it lands.
 */
export type PlannerChange<P extends CheckPhase = CheckPhase> =
  | { kind: 'plan'; tasks: P extends 'land' ? readonly Task[] : unknown }
  | { kind: 'ops'; ops: TaskOp[] };

/** One reason a change was refused: the task and field it is about, or the op. */
export interface PlanChangeError {
  taskId?: string;
  /** A task's field, `skills`, or `tasks` for the plan as a whole. */
  field?: string;
  op?: OpRef;
  message: string;
}

/** A refusal as the planner reads it in prose, its op named first. */
export function planChangeErrorText(error: PlanChangeError): string {
  return opRefusalText(error);
}

export type CheckedChange =
  | {
    ok: true;
    /**
     * The plan's tasks as the change leaves them, assignments resolved. A
     * plan's at submit are the tasks it was accepted as, which landing
     * resolves under the catalog of that moment.
     */
    tasks: Task[];
    /** What landing changes in what the planner wrote, named (ADR-0003): the same at submit as at landing while the catalog holds. */
    adjustments: AssignmentAdjustment[];
    /** What was accepted but not used, or may be missing when a task starts. */
    warnings: string[];
    /** What an edit changed, for the transcript; empty for a plan. */
    summary: string[];
    /** The id each of an edit's handles names. */
    handles: ReadonlyMap<string, string>;
    /** The ids a plan wrote that its tasks do not have, each with the one its task has. */
    landedAs?: ReadonlyMap<string, string>;
    /** The plan's numbers once `tasks` land; absent at submit, where a plan has none yet. */
    numbers?: TaskNumbers;
  }
  | {
    ok: false;
    errors: PlanChangeError[];
    /** The runners the change was held to, for a refusal to name what would be accepted. */
    runners: RunnerId[];
  };

export type PassedChange = Extract<CheckedChange, { ok: true }>;

/** A node's budget as its ledger holds it (ADR-0056 M5): `limit` is where a raise, or a parent's turn taking room back, has moved it past the saved mandate. */
export interface NodeFunds {
  limit: number;
  /** What a carve can take now. */
  left: number;
  /** What a delegated task can still draw on this node: an open child's limit is already spoken for in `left`. */
  stillAsks(task: Pick<Task, 'id' | 'budget'>): number;
}

/** What a change is checked against, read as each check runs: a session's live state, or a one-shot planner's request. */
export interface PlanChangeScope {
  /** The plan's tasks as they stand. */
  tasks(): readonly Task[];
  /** The numbers the plan gave, for what a change adds to take the next; absent, it gave none. */
  numbers?(): TaskNumbers;
  /** The runners a change may put a task on (`assignableRunners`): those enabled now, for a whole plan and an edit alike. */
  runners(kind: PlannerChange['kind']): RunnerId[];
  /** What an assignment is resolved against, with the modes of `runners` and of any a task may be left on. */
  catalog(runners: RunnerId[]): AssignmentCatalog & { runnerModes?: Record<RunnerId, RunnerModeInfo[]> };
  /**
   * The node a change is made on, with what it holds now and how far below the
   * root it stands, read as each check runs (ADR-0056 M4). Absent or undefined,
   * nothing may delegate: a one-shot planner has no node. `offered` is whether
   * the build offers delegation: where it does not, a change meets none of a
   * node's limits (ADR-0055 D21). `budget` is absent while no ledger is open:
   * the mandate's limit is then all this node knows.
   */
  node?(): { mandate: Mandate; level: number; offered: boolean; budget?: NodeFunds } | undefined;
  /** Whether a script can run sealed here (ADR-0036 S6): a change that brings a read-only one waits on this, as an attached skill waits on its lookup. */
  canSeal?(): Promise<boolean>;
  /** Where attached skill names are looked up; absent, none are. */
  skills?(): SkillLookup;
  /** The handles the open turn's committed edits gave, each with its task's id, for a later batch to name them by (ADR-0022 P2). */
  handles?(): ReadonlyMap<string, string>;
  /** A further refusal of what the change leaves: the supervisor's oscillation guard (ADR-0029). */
  guard?(before: readonly Task[], after: readonly Task[]): string | undefined;
  /** The node, below the root: a child's change is held to its mandate, where a commit would otherwise approve with no command (ADR-0056 M6). Absent, or undefined, at the root. */
  child?(): NodeAuthority | undefined;
  /**
   * The run's repo group as the planner was told it (`plannerLayout`), which
   * each task's `repos` are held to. Absent, or undefined, where tasks share
   * the workspace root: no task declares what it writes there.
   */
  repos?(): readonly string[] | undefined;
  /** The files the conversation's messages were sent with, which a task's `attachments` may name; absent, none were. */
  attachments?(): readonly Attachment[];
}

/** What a whole plan's JSON is held to as it is submitted. */
export interface PlanIntake {
  runners: RunnerId[];
  runnerModes?: Record<RunnerId, RunnerModeInfo[]>;
  autonomousDefault?: boolean;
  /** The run's repo group, which each task's `repos` are held to. */
  repos?: readonly string[];
  /** The files a task's `attachments` may name. */
  attachments?: readonly Attachment[];
  /** The plan as it was shown, which a "#5" in the new one is read against. */
  shown?: readonly Task[];
}

const NO_SKILLS: SkillCheck = { errors: [], warnings: [] };

type ChangeCatalog = ReturnType<PlanChangeScope['catalog']>;

/**
 * A change as it would land, read in one tick: an edit's ops applied, or a
 * plan's tasks resolved and, as it commits, laid over the plan's execution
 * state. Every rule judges this, never what the planner wrote.
 */
type Normalized = { before: readonly Task[]; runners: RunnerId[]; catalog: ChangeCatalog } & (
  | { kind: 'ops'; applied: ApplyTaskOpsResult }
  | { kind: 'plan'; tasks: Task[]; adjustments: AssignmentAdjustment[]; landedAs?: ReadonlyMap<string, string>; notes?: string[] }
);

/**
 * The one check a planner's change to the plan meets (ADR-0022, P2), on every
 * route: `submit_plan` and a plan envelope, an edit made through `edit_plan`
 * and a `taskOps` reply, each held to it as it commits, and a whole plan's
 * JSON as it is submitted too. Every rule reads one scope, so a plan accepted
 * at submit is refused as it commits only for something that moved in
 * between, and the adjustments the planner is told are the ones committing
 * made.
 */
export class PlanChangeCheck {
  constructor(private readonly scope: PlanChangeScope) {}

  /** What a whole plan's JSON is held to: what an envelope's parse must hold its candidates to, for both routes to agree. */
  intake(): PlanIntake {
    const runners = this.scope.runners('plan');
    const { runnerModes, autonomousDefault } = this.scope.catalog(runners);
    return { runners, ...(runnerModes ? { runnerModes } : {}), ...(autonomousDefault !== undefined ? { autonomousDefault } : {}), ...this.repoRules(), ...this.fileRules(), shown: this.scope.tasks() };
  }

  /**
   * Hold `change` to every rule at `phase`. Its waits, the skill lookup and
   * the sandbox probe a result that brings a sealed script needs, come before
   * every rule that reads the plan, and the change is read as it would land
   * again after them, so the rules and `then` run in one tick: nothing can
   * move the plan between the check and what is done with it.
   */
  async check<P extends CheckPhase>(change: PlannerChange<P>, phase: P, then?: (passed: PassedChange) => void): Promise<CheckedChange> {
    const read = this.read(change, phase);
    if (read && !read.ok) return this.refused(change, read.errors);
    const lookup = this.scope.skills?.();
    const skills = !lookup ? NO_SKILLS : change.kind === 'ops' ? await checkOpSkills(change.ops, lookup) : await checkPlanSkills(read?.tasks ?? landing(change), lookup);
    let sealable: boolean | undefined;
    let probed = false;
    for (;;) {
      const normal = this.normalize(change, phase, read);
      // Probed once: a plan moved during the probe into bringing one is judged on that answer, which nothing since can have changed.
      if (!probed && (bringsSealedScript(normal) || broughtReadOnly(normal).length > 0)) {
        sealable = await this.scope.canSeal?.();
        probed = true;
        continue;
      }
      const checked = this.rules(change, phase, skills, read, normal, sealable, lookup);
      if (checked.ok) then?.(checked);
      return checked;
    }
  }

  /** {@link check} without the skill lookup, for a change that attaches none or is only being shown. */
  checkNow<P extends CheckPhase>(change: PlannerChange<P>, phase: P): CheckedChange {
    const read = this.read(change, phase);
    if (read && !read.ok) return this.refused(change, read.errors);
    return this.rules(change, phase, NO_SKILLS, read, this.normalize(change, phase, read));
  }

  /** A plan's JSON read into tasks as it is submitted; nothing in it reads the plan. */
  private read<P extends CheckPhase>(change: PlannerChange<P>, phase: P): PlanTasksResult | undefined {
    if (change.kind !== 'plan' || phase !== 'submit') return undefined;
    const { runners, runnerModes, autonomousDefault } = this.intake();
    return validatePlanTasks({ tasks: change.tasks }, runners, runnerModes, autonomousDefault, this.intakeRules());
  }

  /** What a new task is held to past the catalog, on every route: what may delegate, the repo group, and the files it may be handed. */
  private intakeRules(): Pick<IntakeCatalog, 'delegationRefusal' | 'sealsScripts' | 'repos' | 'attachments'> {
    return { ...this.repoRules(), ...this.delegation(), ...this.fileRules() };
  }

  private fileRules(): Pick<IntakeCatalog, 'attachments'> {
    const attachments = this.scope.attachments?.();
    return attachments?.length ? { attachments } : {};
  }

  /** Whether this node may write a delegated task: read on every route, since a parse that took one anyway would only be refused later (ADR-0055 D21). */
  private delegation(): Pick<IntakeCatalog, 'delegationRefusal' | 'sealsScripts'> {
    const node = this.scope.node?.();
    if (!node) return {};
    const { refusal } = delegationStance(node.mandate, node);
    return {
      ...(refusal !== undefined ? { delegationRefusal: refusal } : {}),
      ...(node.offered && node.level > 0 ? { sealsScripts: (task) => runsSealed(node.mandate, task) } : {}),
    };
  }

  private repoRules(): Pick<IntakeCatalog, 'repos'> {
    const repos = this.scope.repos?.();
    return repos ? { repos } : {};
  }

  /**
   * What `change` would leave, read from the scope as it stands. A whole plan
   * that commits is the planner restating every task, which never witnessed
   * one run, so it is laid over the plan's execution state here, ahead of
   * every rule: the rules then judge the order and dependencies that land, a
   * settled task's included (ADR-0022 P2). At submit the plan is still the
   * planner's own, accepted as it wrote it.
   */
  private normalize<P extends CheckPhase>(change: PlannerChange<P>, phase: P, read: PlanTasksResult | undefined): Normalized {
    const runners = this.scope.runners(change.kind);
    const catalog = this.scope.catalog(runners);
    const before = this.scope.tasks();
    const base = { before, runners, catalog };
    if (change.kind === 'ops') {
      return { ...base, kind: 'ops', applied: applyTaskOps(before, change.ops, runners, catalog, this.scope.handles?.(), this.intakeRules(), this.scope.numbers?.()) };
    }
    const submitted = read?.ok ? read.tasks : [...landing(change)];
    if (phase !== 'land') return { ...base, kind: 'plan', tasks: submitted, adjustments: resolveAssignments(submitted, before, catalog).adjustments };
    const { tasks: written, landedAs, insteadOf } = withOwnIds(before, submitted, this.scope.numbers?.() ?? NO_NUMBERS);
    const resolved = resolveAssignments(written, before, catalog);
    const modes = { runnerModes: catalog.runnerModes ?? {}, ...(catalog.autonomousDefault !== undefined ? { autonomousDefault: catalog.autonomousDefault } : {}) };
    const tasks = keepExecutionState(before, resolveReplaces(carryPlannedModes(before, resolved.tasks, modes), before));
    const landed = new Set(flattenTasks(tasks).map((t) => t.id));
    return {
      ...base, kind: 'plan', tasks, adjustments: resolved.adjustments,
      landedAs: new Map([...landedAs].filter(([, id]) => landed.has(id))),
      notes: notAsWritten(before, written, tasks, insteadOf),
    };
  }

  private rules<P extends CheckPhase>(change: PlannerChange<P>, phase: P, skills: SkillCheck, read: PlanTasksResult | undefined, normal: Normalized, canSeal?: boolean, lookup?: SkillLookup): CheckedChange {
    const { before, runners, catalog } = normal;
    const skillErrors: PlanChangeError[] = skills.errors.map((e) => ({ ...e, field: 'skills' }));
    // A skill nothing installed or upstream provides would fail its task at start, its dependents with it (ADR-0024).
    const unprovided = (after: readonly Task[], builtFrom?: ReadonlyMap<string, readonly string[]>): PlanChangeError[] => (lookup ? unprovidedSkills(before, after, lookup, builtFrom).map((e) => ({ ...e, field: 'skills' })) : []);

    if (normal.kind === 'plan') {
      const { tasks } = normal;
      const ungranted = [...this.ungranted(before, tasks), ...this.pastMandate(before, tasks)];
      if (ungranted.length > 0) return this.refused(change, ungranted);
      // A landing plan waited out the rest of its reply, so the runners it was accepted against may be gone (ADR-0003 V1).
      const sealing = canSeal === false ? { canSeal } : {};
      const broken = phase === 'land' || canSeal === false ? rewriteBreaches(before, tasks, runners, catalog.runnerModes, { ...sealing, ...this.repoRules() }) : [];
      // Which tasks a link may name is read off the execution state, which only the landing plan holds.
      if (phase === 'land') broken.push(...replacesRefusals(before, tasks).map((r) => ({ ...r, field: 'replaces' })));
      skillErrors.push(...unprovided(tasks));
      if (broken.length > 0 || skillErrors.length > 0) return this.refused(change, [...broken, ...skillErrors]);
      const warnings = [...(read?.ok ? read.warnings ?? [] : []), ...normal.notes ?? [], ...skills.warnings, ...unreadableInGoals(before, tasks), ...unsealedReadOnly(normal, canSeal), ...pastBudget(before, tasks, catalog, this.scope.node?.())];
      if (phase !== 'land') return { ok: true, tasks, adjustments: normal.adjustments, warnings, summary: [], handles: new Map() };
      // A rewrite that keeps any of the plan's tasks lands in the order it was written, which is its word on what starts first (ADR-0012 T11).
      const had = new Set(before.map((t) => t.id));
      const listed = tasks.some((t) => had.has(t.id)) ? tasks : PlanGraph.listDependenciesFirst(tasks);
      const numbered = numberTasks(before, listed, this.scope.numbers?.() ?? NO_NUMBERS, { rewrite: true });
      return { ok: true, tasks: numbered.tasks, numbers: numbered.numbers, adjustments: normal.adjustments, warnings, summary: [], handles: new Map(), ...(normal.landedAs?.size ? { landedAs: normal.landedAs } : {}) };
    }

    if (skillErrors.length > 0) return this.refused(change, skillErrors);
    const { applied } = normal;
    if (!applied.ok) return this.refused(change, applied.refusals);
    const unprovidedErrors = unprovided(applied.tasks, applied.builtFrom);
    if (unprovidedErrors.length > 0) return this.refused(change, unprovidedErrors);
    const ungranted = [...this.ungranted(before, applied.tasks), ...this.pastMandate(before, applied.tasks)];
    if (ungranted.length > 0) return this.refused(change, ungranted);
    if (canSeal === false) {
      const unsealed = checkPlanInvariants(applied.tasks, runners, catalog.runnerModes, { canSeal }).filter((error) => error.field === 'readOnly');
      if (unsealed.length > 0) return this.refused(change, unsealed);
    }
    const tripped = this.scope.guard?.(before, applied.tasks);
    if (tripped) return this.refused(change, [{ message: tripped }]);
    // Then what landing changes besides the edit's own ops: an untouched task's effort the catalog no longer offers, say.
    const resolved = resolveAssignments(applied.tasks, before, catalog);
    return {
      ok: true,
      tasks: resolved.tasks,
      adjustments: [...applied.adjustments ?? [], ...resolved.adjustments],
      warnings: [...skills.warnings, ...broughtOverlaps(before, resolved.tasks), ...unreadableInGoals(before, resolved.tasks), ...unsealedReadOnly(normal, canSeal), ...pastBudget(before, resolved.tasks, catalog, this.scope.node?.())],
      summary: applied.summary,
      handles: applied.handles ?? new Map(),
      ...(applied.numbers ? { numbers: applied.numbers } : {}),
    };
  }

  /** What a child's mandate leaves out of this change: `replan` for any, and `research` for a research task it brings. */
  private ungranted(before: readonly Task[], after: readonly Task[]): PlanChangeError[] {
    const node = this.scope.child?.();
    if (!node) return [];
    const mandate = node.mandate('off');
    const was = new Map(flattenTasks(before).map((task) => [task.id, task]));
    const needs: Grant[] = ['replan', ...flattenTasks(after).some((task) => task.research && !was.get(task.id)?.research) ? ['research' as const] : []];
    return needs.filter((grant) => !mandate.grants.has(grant)).map((grant) => ({ field: 'tasks', message: missingGrant(node.depth, mandate, grant) }));
  }

  /**
   * What a change leaves past this node's limits (ADR-0055 D2, D19): each
   * delegated task it wrote narrowed as it is written (ADR-0056 M4), the plan's
   * budgets together held to what a carve could give them (M5), and a child held
   * to the kinds of task a child plan may have. Only what this change wrote or made bigger: what
   * stands in the plan is not this edit's to answer for, so a plan past its room
   * can still come down. Whatever passes here, the carve is what decides: spending
   * moves the room after a plan is accepted. How many tasks a plan holds over its
   * life is no limit; a child's unfinished ones meet {@link MAX_UNFINISHED_CHILD_TASKS}.
   */
  private pastMandate(before: readonly Task[], after: readonly Task[]): PlanChangeError[] {
    const node = this.scope.node?.();
    if (!node?.offered) return [];
    const { level } = node;
    const funds = node.budget ?? { limit: node.mandate.limits.tokens, left: node.mandate.limits.tokens, stillAsks: statedBudget };
    const mandate = { ...node.mandate, limits: { ...node.mandate.limits, tokens: funds.limit } };
    const said = ({ status: _status, ...task }: Task) => JSON.stringify(task);
    const was = new Map(flattenTasks(before).map((task) => [task.id, said(task)]));
    const written = flattenTasks(after).filter((task) => was.get(task.id) !== said(task));
    const stood = new Map(flattenTasks(before).map((task) => [task.id, task.budget?.tokens]));
    const errors: PlanChangeError[] = [];
    for (const task of written.filter(({ type }) => type === 'delegated')) {
      const tokens = task.budget?.tokens ?? 0;
      if (tokens > 0 && tokens < MIN_DELEGATED_TOKENS && tokens !== stood.get(task.id)) {
        errors.push({ taskId: task.id, field: 'budget', message: `Task "${task.title}" asks a budget of ${tokens} tokens, and a delegated task needs at least ${MIN_DELEGATED_TOKENS}: its subplanner spends much of that planning. Give it more, or keep the work in this plan.` });
        continue;
      }
      const narrowed = narrow(mandate, delegatedRequest(task, level));
      if (!narrowed.ok) errors.push({ taskId: task.id, field: 'budget', message: mandateRefusalText(narrowed.refusal) });
    }
    const finished = new Set(flattenTasks(before).filter(({ status }) => status === 'completed' || status === 'skipped').map(({ id }) => id));
    const stillAsked = (tasks: readonly Task[]) => tasks.reduce((sum, task) => sum + (task.type !== 'delegated' || finished.has(task.id) ? 0 : funds.stillAsks(task)), 0);
    const asked = stillAsked(after);
    if (errors.length === 0 && asked > funds.left && asked > stillAsked(before)) errors.push({ field: 'tasks', message: mandateRefusalText({ level, field: 'limits.tokens', asked: String(asked), there: String(funds.left) }) });
    if (level === 0) return errors;
    const unfinished = (tasks: readonly Task[]) => flattenTasks(tasks).filter(({ id }) => !finished.has(id)).length;
    const open = unfinished(after);
    if (open > MAX_UNFINISHED_CHILD_TASKS && open > unfinished(before)) errors.push({ field: 'tasks', message: `Level ${level} refused this change: its plan would hold ${open} tasks not finished yet, and the most is ${MAX_UNFINISHED_CHILD_TASKS}. Let some finish first.` });
    for (const task of written) {
      const refused = task.ops ? 'an ops task acts on the user\'s systems from their checkout, so none runs below the root'
        : task.type === 'user' ? 'a manual task waits on a person, and none is below the root'
          // An add lands sealed; an edit that moves a body past the rules keeps what it was.
          : task.type === 'script' && !task.readOnly && runsSealed(mandate, task) ? SCRIPT_PAST_THE_RULES : null;
      if (refused) errors.push({ taskId: task.id, field: 'type', message: `Level ${level} refused Task "${task.title}": ${refused}.` });
    }
    return errors;
  }

  private refused(change: PlannerChange, errors: PlanChangeError[]): CheckedChange {
    return { ok: false, errors, runners: this.scope.runners(change.kind) };
  }
}

/**
 * The most tasks a child plan holds that are not finished yet, subtasks
 * included: a bound on a runaway plan, not a setting (ADR-0055 D19). A runner
 * that reports no tokens is charged an estimate, which sees only what it
 * shows, so the budget may be late to stop its subplanner. High enough that real work never meets it.
 */
const MAX_UNFINISHED_CHILD_TASKS = 500;

function statedBudget({ budget }: Pick<Task, 'budget'>): number {
  return budget?.tokens ?? 0;
}

/**
 * Only a change whose result brings a read-only script waits on the probe, so
 * a flat plan's check takes the turns it always took. An edit's is judged on
 * what it leaves, as a script it adds may be sealed by the mandate rather than
 * by its own `readOnly` (ADR-0056 M9).
 */
function bringsSealedScript(normal: Normalized): boolean {
  const sealed = (task: Task) => task.type === 'script' && task.readOnly === true;
  if (normal.kind === 'plan') return normal.tasks.some(sealed);
  if (!normal.applied.ok) return false;
  const was = new Set(flattenTasks(normal.before).filter(sealed).map((task) => task.id));
  return normal.applied.tasks.some((task) => sealed(task) && !was.has(task.id));
}

/** The read-only AI tasks a change brings: a plan's every one, an edit's new ones. */
function broughtReadOnly(normal: Normalized): Task[] {
  const readOnly = readOnlyIn(normal.catalog);
  if (normal.kind === 'plan') return flattenTasks(normal.tasks).filter(readOnly);
  if (!normal.applied.ok) return [];
  const was = new Set(flattenTasks(normal.before).filter(readOnly).map((task) => task.id));
  return flattenTasks(normal.applied.tasks).filter((task) => readOnly(task) && !was.has(task.id));
}

/** A place on this machine or in Ordewell's own state, as prose names one: a route such as `/users` is neither, and committed skills are in every checkout. */
const OUTSIDE_WORKTREE = /(?<![\w./~-])(?:~\/|[A-Za-z]:[\\/]|\/(?:Users|home|root|tmp|private|var|etc|opt|usr|mnt|media|Volumes)\/|(?:\.\/)?\.ordewell\/(?!skills\/))[^\s"'`<>()[\],;]*/g;

/** What a goal written or changed here names that its child cannot count on reading, which starts in a fresh worktree and sees no more of this conversation than that goal. */
function unreadableInGoals(before: readonly Task[], after: readonly Task[]): string[] {
  const stood = new Map(flattenTasks(before).map((task) => [task.id, task.goal]));
  return flattenTasks(after).flatMap((task) => {
    if (task.type !== 'delegated' || !task.goal || stood.get(task.id) === task.goal) return [];
    const named = [...new Set([...task.goal.matchAll(OUTSIDE_WORKTREE)].map(([path]) => path.replace(/[.:]+$/, '')))];
    return named.length === 0 ? [] : [`The goal of "${task.title}" names ${namedFew(named)}, which its child plan cannot read: it works in a worktree of its own, where an absolute path is outside and .ordewell/ is not checked out. Write what it needs from there into the goal, or name a committed file from the repository's root.`];
  });
}

/**
 * Where no sandbox starts, a read-only task's shell runs only what needs none
 * (ADR-0046): a supervisor that added one to run code saw it fail twelve
 * minutes later, with nothing in its answer to say this host could not. Said,
 * not refused: one that only reads and searches is still the right task.
 */
function unsealedReadOnly(normal: Normalized, canSeal: boolean | undefined): string[] {
  if (canSeal !== false) return [];
  return broughtReadOnly(normal).map((task) => `Task "${task.title}" is read-only, and this machine has no sandbox: it can read and search, and run read-only commands and those the user's allowlist covers, but no test, build or script. If it must run code, make it a change task, or a check that runs on the merged tree.`);
}

/**
 * The rules a landing plan breaks, less those a settled task already broke:
 * it lands as it stood whatever the rewrite says of it, so the planner could
 * write nothing that cures it, as an edit is not held to what the plan already
 * broke.
 */
function rewriteBreaches(
  before: readonly Task[],
  tasks: readonly Task[],
  runners: readonly RunnerId[],
  runnerModes: ChangeCatalog['runnerModes'],
  rules: { canSeal?: boolean; repos?: readonly string[] },
): PlanTaskError[] {
  const errors = checkPlanInvariants(tasks, runners, runnerModes, rules);
  const settled = new Set(flattenTasks(before).filter(isSettledTask).map((task) => task.id));
  if (settled.size === 0) return errors;
  const told = (error: PlanTaskError) => `${error.taskId ?? ''}\u0000${error.field}\u0000${error.message}`;
  const fresh = new Set(newBreaches(before, tasks, runners, runnerModes, rules.repos).map(({ error }) => told(error)));
  return errors.filter((error) => !error.taskId || !settled.has(error.taskId) || fresh.has(told(error)));
}

/** Read-only is the mode a runner tags so (ADR-0046), as the plan stores it; a task saved with the flag reads so too. */
const readOnlyIn = (catalog: Normalized['catalog']) => (task: Task): boolean => task.type === 'ai' && (task.readOnly === true || isReadOnly(task, catalog));

/** What the tasks still to run that spend this node's own budget typically come to, and how many they are. */
function typicalSpend(tasks: readonly Task[], readOnly: (task: Task) => boolean): { count: number; tokens: number } {
  const open = flattenTasks([...tasks]).filter((task) => task.type === 'ai' && task.status !== 'completed' && task.status !== 'skipped');
  return { count: open.length, tokens: open.reduce((sum, task) => sum + (readOnly(task) ? TYPICAL_REVIEW_TOKENS : TYPICAL_ATTEMPT_TOKENS), 0) };
}

/**
 * A child's plan its budget would not carry to the end, said as it is written
 * (ADR-0056 M5): six investigations on 25 million ran three and stopped. Said,
 * not refused, since what an attempt spends is only an estimate.
 */
function pastBudget(before: readonly Task[], after: readonly Task[], catalog: Normalized['catalog'], node: ReturnType<NonNullable<PlanChangeScope['node']>>): string[] {
  if (!node?.offered || node.level === 0) return [];
  const left = node.budget?.left ?? node.mandate.limits.tokens;
  const readOnly = readOnlyIn(catalog);
  const { count, tokens } = typicalSpend(after, readOnly);
  if (count === 0 || tokens <= left || tokens <= typicalSpend(before, readOnly).tokens) return [];
  const million = (n: number) => `${Math.round(n / 100_000) / 10} million`;
  return [`This plan may not fit its budget: ${count} ${count === 1 ? 'task' : 'tasks'} still to run typically come to about ${million(tokens)} tokens (${million(TYPICAL_ATTEMPT_TOKENS)} for a change, ${million(TYPICAL_REVIEW_TOKENS)} for a read-only investigation or review), and ${million(left)} are left for tasks. Those the budget does not reach are stopped unfinished. Choose now: join or leave out tasks, run what matters most first, or ask the plan above for more with checkpoint.`];
}

/** The overlaps an edit brought (ADR-0057 R6): what stood before it was answered then. */
function broughtOverlaps(before: readonly Task[], after: readonly Task[]): string[] {
  const standing = new Set(scopeOverlaps(before));
  return scopeOverlaps(after).filter((said) => !standing.has(said));
}

/**
 * Whether a child's script runs sealed (ADR-0056 M9): capability is held at the
 * boundary, so all of them do but a body the rules of every level cover, in a
 * child that holds `effect`. A script body is covered by nothing (ADR-0035).
 * While the root is Full with autorun a child's run as the root's do, but for
 * one the user's own exclusions hold for at any level, which a rule of theirs
 * can still cover: `unattended` stands for `effect` there.
 */
export function runsSealed({ grants, effectRules, unattended }: Mandate, task: Pick<Task, 'commands' | 'script' | 'timeoutMs'>): boolean {
  const body = scriptBodyOf({ ...task, type: 'script' });
  if (body && unattended && effectRules.length > 0 && !effectRules.some((rules) => userExcludes(rules, body))) return false;
  return !(unattended || grants.has('effect')) || !body || effectRules.length === 0 || !effectRules.every((rules) => effectRuleFor(rules, body) && !userNames(rules, body));
}

/**
 * The commands a child's script may run unsealed, as {@link runsSealed} reads
 * them: one list of rules for each level's, each named once. Undefined where
 * every script runs sealed.
 */
export function unsealedEffects({ grants, effectRules }: Mandate): string[][] | undefined {
  if (!grants.has('effect') || effectRules.length === 0 || effectRules.some(({ rules }) => rules.length === 0)) return undefined;
  const lists = effectRules.map(({ rules }) => rules.map(({ text }) => text));
  return [...new Map(lists.map((list) => [JSON.stringify(list), list])).values()];
}

/** A landing plan's tasks: its phase's type says they are tasks, not JSON. */
function landing(change: Extract<PlannerChange, { kind: 'plan' }>): readonly Task[] {
  return change.tasks as readonly Task[];
}

/**
 * The scope of a planner with no session behind it: a one-shot plan, checked
 * against the request that asked for it and an empty plan.
 */
export function requestScope(request: {
  runners: RunnerId[];
  runnerModes?: Record<RunnerId, RunnerModeInfo[]>;
  autonomousDefault?: boolean;
  modelsByRunner?: AssignmentCatalog['modelsByRunner'];
  perRunnerAllowlist?: AssignmentCatalog['perRunnerAllowlist'];
  taskSkills?: SkillLookup;
  /** Where the request said its tasks will work: a group's repos are what each task's `repos` are held to. */
  isolatedExecution?: IsolatedExecution;
}): PlanChangeScope {
  const { taskSkills, isolatedExecution } = request;
  return {
    tasks: () => [],
    runners: () => request.runners,
    catalog: () => ({
      modelsByRunner: request.modelsByRunner ?? {},
      ...(request.runnerModes ? { runnerModes: request.runnerModes } : {}),
      ...(request.perRunnerAllowlist ? { perRunnerAllowlist: request.perRunnerAllowlist } : {}),
      ...(request.autonomousDefault !== undefined ? { autonomousDefault: request.autonomousDefault } : {}),
    }),
    ...(taskSkills ? { skills: () => taskSkills } : {}),
    ...(isolatedExecution ? { repos: () => isolatedExecution.repos } : {}),
  };
}

/**
 * The ids a submitted plan reuses for tasks of its own. Planners number their
 * ids alike in every plan ("task-1"), so one that starts over names each new
 * task as an old one. It starts over when none of the tasks it shares an id
 * with keeps its title or its prompt. Those that ran stay in the plan beside
 * its own, with what they are part of (`keepExecutionState`).
 *
 * One that restates any of them edits the plan, and an id it shares is then
 * the old task's, reworded or not, for as long as that can still run. Where it
 * cannot, what was written would be lost under it, so it is a task of its own
 * unless it is the same one in other words.
 */
function writtenAnew(before: readonly Task[], written: readonly Task[]): ReadonlySet<string> {
  const had = new Map(flattenTasks(before).map((t) => [t.id, t]));
  const shared = flattenTasks(written).flatMap((t) => { const was = had.get(t.id); return was ? [{ t, was }] : []; });
  if (!shared.some(({ t, was }) => sameTask(t, was))) return new Set(shared.map(({ t }) => t.id));
  const checkBefore = checksOfBodies(before);
  const checkWritten = checksOfBodies(written);
  // A loop's body runs when its check says so, whatever state it stands in: it goes the way of its check.
  const inSameLoop = (id: string): boolean => checkWritten.has(id) && checkBefore.get(id)?.id === checkWritten.get(id)!.id;
  // A failed task that is not kept leaves the plan, so one written to redo it would have nothing to redo.
  const redoesFailed = ({ t, was }: typeof shared[number]): boolean => was.status === 'failed' && (t.replaces ?? []).some((ref) => ref === was.id || resolveTaskRef(before, ref)?.id === was.id);
  const anew = new Set(shared.filter((both) => !redoesFailed(both)).filter(({ t, was }) => (was.status === 'skipped' || standsAsItIs(was, t)) && !sameTask(t, was) && !inSameLoop(t.id)).map(({ t }) => t.id));
  const parentBefore = new Map(flattenTasksWithParents(before).map(({ task, parent }) => [task.id, parent?.id]));
  const parentWritten = new Map(flattenTasksWithParents(written).map(({ task, parent }) => [task.id, parent?.id]));
  const under = (parents: ReadonlyMap<string, string | undefined>, id: string, is: (parent: string) => boolean): boolean => {
    for (let parent = parents.get(id); parent !== undefined; parent = parents.get(parent)) if (is(parent)) return true;
    return false;
  };
  // What the old task, put back whole, still holds is new where it is written again, and so is a part of the old one written as a part of the new.
  const goesAlong = (id: string): boolean => under(parentBefore, id, (parent) => anew.has(parent) && (holdsSettledWork(had.get(parent)!) || under(parentWritten, id, (now) => now === parent)))
    || anew.has(checkWritten.get(id)?.id ?? '');
  for (let size = -1; size !== anew.size;) {
    size = anew.size;
    for (const { t } of shared) if (goesAlong(t.id)) anew.add(t.id);
  }
  return anew;
}

const restates = (t: Task, was: Task): boolean => t.title === was.title || (t.prompt !== undefined && t.prompt === was.prompt);

/** Whether `t` is `was` written again, in its own words or nearly. */
const sameTask = (t: Task, was: Task): boolean => restates(t, was) || reworded(t, was);

const quoted = (task: Task): string => `${JSON.stringify(task.title)} (${task.status})`;

/**
 * Where a rewrite landed as something else than it reads: a task that stands
 * beside a new one written with its id, one kept as it is though it was
 * written otherwise, one that will not run, and one that is nowhere, since
 * what it was written under is kept as it is. Whether two texts are one task
 * is a guess, so the planner is told of each, and can put a wrong one right.
 */
function notAsWritten(before: readonly Task[], written: readonly Task[], landed: readonly Task[], insteadOf: ReadonlyMap<string, string>): string[] {
  const had = new Map(flattenTasks(before).map((t) => [t.id, t]));
  const has = new Map(flattenTasks(landed).map((t) => [t.id, t]));
  const beside: string[] = [];
  const kept: string[] = [];
  const skipped: string[] = [];
  const lost: string[] = [];
  const differs = (a: Task, b: Task): boolean => a.type !== b.type || a.title !== b.title || workOf(a) !== workOf(b);
  for (const { task, parent } of flattenTasksWithParents(written)) {
    const title = JSON.stringify(task.title);
    const old = has.get(insteadOf.get(task.id) ?? '');
    const was = had.get(task.id);
    const now = has.get(task.id);
    if (!now) lost.push(`${title}${parent ? ` under ${JSON.stringify(parent.title)}` : ''}`);
    else if (old && !sameTask(task, old)) beside.push(`${title} is a new task beside ${quoted(old)}`);
    else if (differs(task, now)) kept.push(`${title} is ${quoted(now)}`);
    else if (now.status === 'skipped' && (!was || differs(was, now))) skipped.push(title);
  }
  return [
    ...(beside.length > 0 ? [`An id was written for a task that does not read as the one that has it, so both are in the plan: ${beside.join(', ')}. If one is the same work, remove the new one.`] : []),
    ...(kept.length > 0 ? [`Read as a task that is kept as it stands, so nothing written of it was taken: ${kept.join(', ')}. If one is other work, add it as a task of its own.`] : []),
    ...(skipped.length > 0 ? [`Will not run, since the task was skipped before or its loop's check has passed: ${skipped.join(', ')}. Re-arm one that is still to do.`] : []),
    ...(lost.length > 0 ? [`Not added, since the task it was written under is kept as it stands: ${lost.join(', ')}. Add it as a task of its own if it is still to do.`] : []),
  ];
}

/** An id {@link withOwnIds} gave: the one that was written, and which task to have it this is. */
const GIVEN_AGAIN = /^(.+)--(\d+)$/;

/**
 * A plan's tasks, each under an id no other task ever had: what a task did,
 * handed over and was approved for is kept by its id, so one that took another's
 * would answer for it. An id that reads as a number is no task's either, or "5"
 * would name one task by its id and another by its number. `landedAs` holds
 * each id that was written and is not the one its task has, and `insteadOf`,
 * by the id of a new task, the one it was written with that is another's.
 *
 * A planner goes on writing the ids it wrote before, so one is read as the task
 * it restates among those it was written for, else as the latest of them. A
 * task of the plan keeps the id it has, whatever it is.
 */
function withOwnIds(before: readonly Task[], written: readonly Task[], { gone }: TaskNumbers): { tasks: Task[]; landedAs: ReadonlyMap<string, string>; insteadOf: ReadonlyMap<string, string> } {
  const had = new Map(flattenTasks(before).map((t) => [t.id, t]));
  const wrote = new Map(flattenTasks(written).map((t) => [t.id, t]));
  const used = new Set([...had.keys(), ...gone.map((g) => g.id)]);
  const latest = (ids: Iterable<string>, stem: string): number => {
    let last = 0;
    for (const id of ids) {
      const [, of, again] = GIVEN_AGAIN.exec(id) ?? [];
      if (of === stem) last = Math.max(last, Number(again));
    }
    return last;
  };
  const known = new Map<string, string>();
  const read = new Set<string>();
  for (const [id, task] of wrote) {
    // One that merely ends so was written so: no task was given another id for it.
    if (!used.has(id) && !readsAsNumber(id)) continue;
    const given = [...had.keys()]
      .filter((other) => GIVEN_AGAIN.exec(other)?.[1] === id && !wrote.has(other))
      .sort((a, b) => latest([b], id) - latest([a], id));
    // An id that was itself given again gives its stem's next one, so what was written with it is among those.
    const stem = GIVEN_AGAIN.exec(id)?.[1];
    const alike = stem === undefined ? [] : [...had.keys()].filter((other) => GIVEN_AGAIN.exec(other)?.[1] === stem && !wrote.has(other));
    const those = [...(had.has(id) ? [id] : []), ...given, ...alike].filter((other) => !read.has(other));
    const own = those.find((other) => restates(task, had.get(other)!)) ?? those.find((other) => reworded(task, had.get(other)!)) ?? given.find((other) => !read.has(other));
    if (own) { known.set(id, own); read.add(own); }
  }
  const anew = writtenAnew(before, renamed(written, known));
  const landedAs = new Map<string, string>();
  const insteadOf = new Map<string, string>();
  for (const id of wrote.keys()) {
    const own = known.get(id) ?? id;
    if (had.has(own) && !anew.has(own)) {
      if (own !== id) landedAs.set(id, own);
    } else if (readsAsNumber(id) || used.has(id)) {
      const stem = GIVEN_AGAIN.exec(id)?.[1] ?? id;
      const next = `${stem}--${Math.max(1, latest(used, stem), latest(wrote.keys(), stem)) + 1}`;
      used.add(next);
      landedAs.set(id, next);
      if (had.has(own)) insteadOf.set(next, own);
    }
  }
  return { tasks: renamed(written, landedAs), landedAs, insteadOf };
}

/** `tasks` with each id in `ids` replaced, wherever one of them names it. */
function renamed(tasks: readonly Task[], ids: ReadonlyMap<string, string>): Task[] {
  if (ids.size === 0) return [...tasks];
  const named = (id: string): string => ids.get(id) ?? id;
  return tasks.map((t) => ({
    ...t,
    id: named(t.id),
    dependencies: t.dependencies.map(named),
    ...(t.loop ? { loop: { ...t.loop, body: t.loop.body.map(named) } } : {}),
    // A task that redoes the one whose id it was written with names that one, not itself.
    ...(t.replaces ? { replaces: t.replaces.map((id) => (id === t.id ? id : named(id))) } : {}),
    subtasks: renamed(t.subtasks ?? [], ids),
  }));
}
