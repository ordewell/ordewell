import type { ExecutionCommandName, SupervisorLevel } from '../models/Execution';
import type { RunnerId, Task } from '../models/Task';
import type { TokenLimit } from '../models/TokenLimit';
import type { EffectRules } from './effectAllowlist';
import { DEPTH_LIMIT } from './runSettingsDefaults';

export { DEPTH_LIMIT };

/**
 * The mandate (ADR-0056): what a node may do without a person, and within what
 * limits. The root's is derived on each read from today's settings and never
 * saved; a child's is one pure function of its parent's and its request, which
 * can only narrow what the parent may hand on. Authority only: capability stays
 * at the boundary a session runs in, and a prompt enforces nothing.
 */

export const GRANTS = ['observe', 'steer', 'control', 'replan', 'approve', 'delegate', 'effect', 'research', 'merge'] as const;

/** Each is a set of things a node may do unasked (M2). */
export type Grant = (typeof GRANTS)[number];

/** What a mandate could not finish without: a child holds these unasked, and `narrow` refuses one that would lack any (M2). */
export const FLOOR_GRANTS: readonly Grant[] = ['observe', 'steer', 'control', 'replan', 'approve', 'merge'];

/** What a delegated task with no `grants` asks past the floor (M2). */
const DEFAULT_CHILD_GRANTS: readonly Grant[] = ['delegate', 'research'];

/** What a child is given to run in when its task states no time (M3). */
export const DEFAULT_CHILD_WALL_CLOCK_MS = 24 * 60 * 60 * 1000;

export interface MandateLimits {
  /** The most this node may spend, null for no limit; the root's is what each subplanner of its plan may, from the setting (M3, M5). */
  tokens: TokenLimit;
  /** Null: no limit, which only the root has. */
  wallClockMs: number | null;
  /** How many levels may still open below this node. */
  depth: number;
  runners: readonly RunnerId[];
  /** The models a runner is held to; a runner not named may use any it offers, as the user's allowlist reads. */
  models: Readonly<Record<RunnerId, readonly string[]>>;
}

export interface MandateExclusions {
  protectedPaths: readonly string[];
}

export interface Mandate {
  /** What this node may do. */
  grants: ReadonlySet<Grant>;
  /** What it may hand a child. */
  grantable: ReadonlySet<Grant>;
  /** Read in place of the global level. */
  autonomy: 'full' | 'guarded';
  limits: MandateLimits;
  /** These only accumulate. */
  exclusions: MandateExclusions;
  /** One per level, each with its own `!` rules: a command must match at every level (M4). */
  effectRules: readonly EffectRules[];
  /** The level of `effectRules` this node's own request added: all of it a node keeps, the levels above being read as they stand (M1). */
  ownEffectRules: readonly EffectRules[];
  /**
   * Its scripts run as the root planner's do (M9): true only while the root is
   * Full with autorun, where nobody is asked, and no level's written `grants`
   * left `effect` out. The user's own exclusions still seal one.
   */
  unattended: boolean;
  /** What this node's own request left of `autonomy` and `unattended`, both read against the levels above as they stand (M1). */
  own: { autonomy: Mandate['autonomy']; unattended: boolean };
}

/** What the root's mandate is read from, each where it lives today (M1). */
export interface RootSettings {
  /** The run's own copy: where a guard or a failure lowers it, and the user's change lands. */
  level: SupervisorLevel;
  autorun: boolean;
  autonomous: boolean;
  /** The person's limit for each main subplanner; 0 is delegation off (ADR-0055 D21). */
  delegationTokens: number;
  /** They chose no limit: `delegationTokens` then only says that delegation is on. */
  delegationUnlimited?: boolean;
  /** How deep the user lets the tree go; absent is the default (ADR-0055 D19). */
  depth?: number;
  /** The effect allowlist, absent where nothing was read. */
  effects?: EffectRules;
  runners: readonly RunnerId[];
  models: Readonly<Record<RunnerId, readonly string[]>>;
}

/** What a delegated task asks of the mandate it is given. `grants` names what it asks for past the floor; absent asks for `delegate` and `research` (M2). */
export interface MandateRequest {
  /** The level of the node narrowing, the root being 0: the one a refusal names. */
  level: number;
  /** Its task lands nothing, so it reaches out only where its `grants` name `effect` (M9). */
  readOnly?: boolean;
  grants?: readonly Grant[];
  autonomy?: Mandate['autonomy'];
  /** A budget its planner wrote; absent shares what is above it (M5). */
  tokens?: number;
  wallClockMs?: number;
  depth?: number;
  runners?: readonly RunnerId[];
  models?: Readonly<Record<RunnerId, readonly string[]>>;
  protectedPaths?: readonly string[];
  effectRules?: EffectRules;
}

export interface MandateRefusal {
  level: number;
  field: string;
  asked: string;
  there: string;
}

export type Narrowed = { ok: true; mandate: Mandate } | { ok: false; refusal: MandateRefusal };

export function mandateRefusalText({ level, field, asked, there }: MandateRefusal): string {
  return `Level ${level} refused ${field}: asked ${asked}, and there is ${there}.`;
}

/** By the level alone: autorun, autonomy, the effect allowlist and delegation are settings of their own (M2). */
const LEVEL_GRANTS: Record<SupervisorLevel, readonly Grant[]> = {
  off: ['research'],
  watch: ['observe', 'research'],
  act: ['observe', 'steer', 'control', 'replan', 'research', 'merge'],
};

/** What delegation on lets a subplanner hold, whatever the root's level: the level is what the root planner does in its own turns (M2). */
const DELEGATED_GRANTS: readonly Grant[] = [...FLOOR_GRANTS, 'research', 'delegate'];

/** A root's depth: the user's, held within 1 and the hard cap, as a child's is held within its parent's (ADR-0055 D19). */
function rootDepth(set: number | undefined): number {
  return set === undefined || !Number.isFinite(set) ? DEPTH_LIMIT.default : Math.min(DEPTH_LIMIT.hard, Math.max(1, Math.floor(set)));
}

/**
 * The root's mandate, as it stands now (M1): built afresh on each read, so an
 * Act that a guard lowered reads Watch at the next check, and nothing saved
 * could disagree with the settings.
 */
export function rootMandate(settings: RootSettings): Mandate {
  const effect = (settings.effects?.rules.length ?? 0) > 0;
  const delegation = settings.delegationTokens > 0;
  const effectRules = settings.effects ? [settings.effects] : [];
  const autonomy = settings.autonomous ? 'full' as const : 'guarded' as const;
  // Without the rules read, nobody could say what the user excluded.
  const unattended = delegation && settings.autorun && settings.autonomous && settings.effects !== undefined;
  return {
    grants: new Set<Grant>([
      ...LEVEL_GRANTS[settings.level],
      ...(settings.autorun ? ['approve' as const] : []),
      ...(effect ? ['effect' as const] : []),
      ...(delegation ? ['delegate' as const] : []),
    ]),
    grantable: new Set<Grant>(delegation ? [...DELEGATED_GRANTS, ...(effect ? ['effect' as const] : [])] : []),
    autonomy,
    limits: {
      tokens: settings.delegationUnlimited ? null : settings.delegationTokens,
      wallClockMs: null,
      depth: rootDepth(settings.depth),
      runners: settings.runners,
      models: settings.models,
    },
    exclusions: { protectedPaths: [] },
    effectRules,
    ownEffectRules: effectRules,
    unattended,
    own: { autonomy, unattended },
  };
}

/**
 * What holds at a node now (M1): its saved mandate within every ancestor's
 * `grantable` as it stands, under every ancestor's effect rules, autonomy and
 * `unattended` as they stand, so a change at the root reaches the subtree at
 * the next check. This reading intersects and refuses nothing: the floor binds
 * {@link narrow}, which writes a new child, not this.
 */
export function heldMandate(saved: Mandate, ancestors: readonly Mandate[]): Mandate {
  const within = (grants: ReadonlySet<Grant>) => new Set([...grants].filter((grant) => ancestors.every((ancestor) => ancestor.grantable.has(grant))));
  const effectRules = [...ancestors.flatMap((ancestor) => ancestor.effectRules), ...saved.ownEffectRules];
  const full = saved.own.autonomy === 'full' && ancestors.every(({ autonomy }) => autonomy === 'full');
  return {
    ...saved,
    grants: within(saved.grants), grantable: within(saved.grantable), effectRules,
    autonomy: full ? 'full' : 'guarded',
    unattended: full && saved.own.unattended && ancestors.length > 0 && ancestors.every(({ unattended }) => unattended),
  };
}

type Ruled<T> = { value: T } | { refused: Omit<MandateRefusal, 'level'> };

type Rules<Of, From> = { [K in keyof Of]-?: (parent: From, request: MandateRequest) => Ruled<Of[K]> };

const listed = (grants: Iterable<Grant>): string => [...grants].sort().join(', ') || 'nothing';

/**
 * An empty list allows any model, as the user's allowlist reads, so a set that
 * keeps nothing is refused here: written down, it would be the widest answer.
 */
function intersectModels(parent: MandateLimits['models'], asked: MandateLimits['models'] = {}): Ruled<MandateLimits['models']> {
  const models: Record<RunnerId, readonly string[]> = { ...parent };
  for (const [runner, wanted] of Object.entries(asked)) {
    const held = parent[runner] ?? [];
    const kept = held.length > 0 ? held.filter((model) => wanted.includes(model)) : wanted;
    if (kept.length === 0) return { refused: { field: 'limits.models', asked: `${runner}: ${wanted.join(', ') || 'nothing'}`, there: `${runner}: ${held.join(', ') || 'any'}` } };
    models[runner] = kept;
  }
  return { value: models };
}

/** The depth a child is left with, as `LIMIT_RULES.depth` carves it; read by what a child may hand on too. */
const childDepth = (depth: number, asked: number | undefined): number => Math.min(depth - 1, asked ?? depth - 1);

const LIMIT_RULES: Rules<MandateLimits, MandateLimits> = {
  // A cap, never a share: one past the parent's only means the parent's holds first, so nothing is refused for its size.
  tokens: ({ tokens }, { tokens: asked }) => {
    if (asked !== undefined && asked <= 0) return { refused: { field: 'limits.tokens', asked: String(asked), there: 'a budget above 0, or none written' } };
    return { value: asked === undefined ? tokens : tokens === null ? asked : Math.min(tokens, asked) };
  },
  wallClockMs: ({ wallClockMs: left }, { wallClockMs: asked }) => {
    if (asked === undefined) return { value: left === null ? DEFAULT_CHILD_WALL_CLOCK_MS : Math.min(left, DEFAULT_CHILD_WALL_CLOCK_MS) };
    if (asked <= 0 || (left !== null && asked > left)) return { refused: { field: 'limits.wallClockMs', asked: String(asked), there: left === null ? 'no limit' : String(left) } };
    return { value: asked };
  },
  depth: ({ depth }, { depth: asked }) => {
    if (depth <= 0) return { refused: { field: 'limits.depth', asked: 'a child', there: 'no depth left' } };
    const { hard } = DEPTH_LIMIT;
    if (asked !== undefined && asked > hard) return { refused: { field: 'limits.depth', asked: String(asked), there: `a hard limit of ${hard}` } };
    return { value: childDepth(depth, asked) };
  },
  runners: ({ runners }, { runners: asked }) => {
    if (!asked) return { value: runners };
    const kept = runners.filter((runner) => asked.includes(runner));
    return kept.length > 0 ? { value: kept } : { refused: { field: 'limits.runners', asked: asked.join(', ') || 'nothing', there: runners.join(', ') || 'nothing' } };
  },
  models: ({ models }, { models: asked }) => intersectModels(models, asked),
};

/** The one rule for who may delegate: `delegate` is worth nothing with no depth left, since every delegated task written there would be refused (ADR-0055 D19). */
const mayDelegate = (grants: ReadonlySet<Grant>, depth: number): boolean => grants.has('delegate') && depth > 0;

/**
 * Both `grants` and `grantable`: a child hands on what it holds (M2). Absent
 * `grants` ask for `delegate` and `research` too, so a subtree nests by default
 * and explores the way its prompt teaches, with read-only tasks bounded by its
 * own budget; a written list is the whole ask, so one that leaves either out
 * withholds it. `effect` comes only by name, and `delegate` goes only where
 * the child could use it ({@link mayDelegate}).
 */
function handedOn(parent: Mandate, request: MandateRequest): Ruled<ReadonlySet<Grant>> {
  const asked = new Set<Grant>([...FLOOR_GRANTS, ...(request.grants ?? DEFAULT_CHILD_GRANTS)]);
  const lost = FLOOR_GRANTS.some((grant) => !parent.grantable.has(grant));
  if (lost) return { refused: { field: 'grants', asked: listed(asked), there: listed(parent.grantable) } };
  const delegates = mayDelegate(parent.grantable, childDepth(parent.limits.depth, request.depth));
  return { value: new Set([...asked].filter((grant) => (grant === 'delegate' ? delegates : parent.grantable.has(grant)))) };
}

/**
 * What a request leaves of the levels above it, whatever they hold now: Full
 * unless it asked for Guarded, and scripts as the root's unless the parent
 * wrote a list without `effect`, or a task that lands nothing did not name it.
 */
const ownTerms = ({ autonomy, grants, readOnly }: MandateRequest): Mandate['own'] => ({
  autonomy: autonomy ?? 'full',
  unattended: autonomy !== 'guarded' && (grants ? grants.includes('effect') : !readOnly),
});

/** Each field's rule. Mapped over the keys, so a new field or limit fails to compile until it has one. */
const MANDATE_RULES: Rules<Mandate, Mandate> = {
  grants: handedOn,
  grantable: handedOn,
  autonomy: ({ autonomy }, { autonomy: asked }) => ({ value: autonomy === 'guarded' || asked === 'guarded' ? 'guarded' : 'full' }),
  limits: ({ limits }, request) => applyRules<MandateLimits, MandateLimits>(LIMIT_RULES, limits, request),
  exclusions: ({ exclusions }, { protectedPaths }) => ({ value: { protectedPaths: [...new Set([...exclusions.protectedPaths, ...(protectedPaths ?? [])])] } }),
  effectRules: ({ effectRules }, { effectRules: asked }) => ({ value: asked ? [...effectRules, asked] : effectRules }),
  ownEffectRules: (_parent, { effectRules: asked }) => ({ value: asked ? [asked] : [] }),
  unattended: ({ unattended }, request) => ({ value: unattended && ownTerms(request).unattended }),
  own: (_parent, request) => ({ value: ownTerms(request) }),
};

function applyRules<Of extends object, From>(rules: Rules<Of, From>, parent: From, request: MandateRequest): Ruled<Of> {
  const value = {} as Of;
  for (const key of Object.keys(rules) as (keyof Of)[]) {
    const ruled = rules[key](parent, request);
    if ('refused' in ruled) return ruled;
    value[key] = ruled.value;
  }
  return { value };
}

/**
 * A child's mandate (M4), or the refusal that names the level that refused,
 * the field, what was asked and what is there. Pure, and written to be proved:
 * no result is wider than its parent. `parent.limits.wallClockMs` is what the
 * parent has left, which is the caller's to read; what is spent of a token limit
 * is the ledger's.
 */
export function narrow(parent: Mandate, request: MandateRequest): Narrowed {
  const ruled = applyRules<Mandate, Mandate>(MANDATE_RULES, parent, request);
  return 'refused' in ruled
    ? { ok: false, refusal: { level: request.level, ...ruled.refused } }
    : { ok: true, mandate: ruled.value };
}

/** What a delegated task asks of the mandate it is given (M4), written the one way plan time and the carve both read. */
export function delegatedRequest(task: Pick<Task, 'grants' | 'budget' | 'protectedPaths' | 'readOnly'>, level: number): MandateRequest {
  return {
    level,
    ...(task.readOnly ? { readOnly: true } : {}),
    ...(task.grants ? { grants: task.grants } : {}),
    ...(task.budget?.tokens !== undefined ? { tokens: task.budget.tokens } : {}),
    ...(task.budget?.wallClockMs !== undefined ? { wallClockMs: task.budget.wallClockMs } : {}),
    ...(task.protectedPaths ? { protectedPaths: task.protectedPaths } : {}),
  };
}

/**
 * Whether a delegated task asks for a grant it did not ask for before. Its
 * scripts' leave to run as the root's is one of them, which a task with no
 * list has and one with a list has by name ({@link ownTerms}).
 */
export function asksMoreGrants(before: Pick<Task, 'grants' | 'readOnly'>, after: Pick<Task, 'grants' | 'readOnly'>): boolean {
  const asked = (task: Pick<Task, 'grants' | 'readOnly'>): Grant[] => [
    ...(task.grants ?? DEFAULT_CHILD_GRANTS),
    ...(ownTerms(delegatedRequest({ grants: task.grants, readOnly: task.readOnly }, 1)).unattended ? ['effect' as const] : []),
  ];
  const had = new Set(asked(before));
  return asked(after).some((grant) => !FLOOR_GRANTS.includes(grant) && !had.has(grant));
}

/**
 * What live settings leave of what a child's limits hold (M3): the settings can
 * take a runner or a model away from a running child and never hand one back,
 * so limits carved with a list stay a list when the user clears theirs. A
 * runner the two lists share no model on is taken away, for an empty list
 * would allow it any.
 */
export function withinLimits(limits: Pick<MandateLimits, 'runners' | 'models'>, enabled: readonly RunnerId[], allowlist: Readonly<Record<string, string[]>>): { runners: RunnerId[]; allowlist: Record<string, string[]> } {
  const models = { ...allowlist };
  const noneLeft = new Set<RunnerId>();
  for (const [runner, held] of Object.entries(limits.models)) {
    if (held.length === 0) continue;
    const live = allowlist[runner] ?? [];
    const kept = live.length > 0 ? held.filter((model) => live.includes(model)) : [...held];
    if (kept.length === 0) noneLeft.add(runner);
    models[runner] = kept.length > 0 ? kept : [...held];
  }
  return { runners: enabled.filter((runner) => limits.runners.includes(runner) && !noneLeft.has(runner)), allowlist: models };
}

/** The grant each command needs (M2); null for the user's own controls, which no grant reaches. */
export const COMMAND_GRANTS: Readonly<Record<ExecutionCommandName, Grant | null>> = {
  run_plan: 'control',
  run_task: 'control',
  stop_task: 'control',
  stop_run: 'control',
  retry_task: 'control',
  message_task: 'steer',
  answer_approval: 'steer',
  merge_all: 'merge',
  skip_task: 'control',
  force_start: null,
  mark_complete: null,
  mark_not_done: null,
  revert_task: null,
  interrupt_task: null,
  force_send_queued: null,
  remove_queued: null,
  cancel_resume: null,
  answer_checkpoint: 'steer',
  approve_review: null,
  run_script: 'control',
  resume_run: null,
};

/** Whether a mandate lets a node run `command` unasked. */
export function allowsCommand(mandate: Mandate, command: ExecutionCommandName): boolean {
  const grant = COMMAND_GRANTS[command];
  return grant !== null && mandate.grants.has(grant);
}

/** Why a node refuses what its mandate leaves out, naming the level that refused (M4). */
export function missingGrant(depth: number, mandate: Mandate, needed: string): string {
  return `Level ${depth} refused this: it needs the ${needed} grant, and this node holds ${listed(mandate.grants)}.`;
}

/** Whether a node may delegate, and what that comes to for its planner, its plan and its children. */
export interface DelegationStance {
  /** Its planner is taught delegated tasks, and a plan that holds one is taken. */
  taught: boolean;
  /** Why one is refused; null where none is. Undefined where the planner was never taught the grant a reason would name, so it is refused as in a build with no delegation (ADR-0055 D21). */
  refusal: string | null | undefined;
  /** What a delegated task of its plan can ask for past the floor. */
  grantable: readonly Grant[];
}

/**
 * The one answer to whether a node may delegate (ADR-0055 D19, D21): what its
 * planner is taught, what its plan is held to and what it hands a child are
 * read here, so none can promise what another refuses. `offered` is the build's
 * switch. What a limit still has room for is not asked: it moves as the tree
 * spends, and a node that meets it stops or waits there.
 */
export function delegationStance(mandate: Mandate, { offered, level }: { offered: boolean; level: number }): DelegationStance {
  const { limits: { depth }, unattended } = mandate;
  // A list that names nothing else would seal a child's scripts with its planner never told the word that keeps them open (M9).
  const grants = new Set<Grant>([...mandate.grants, ...(unattended ? ['effect' as const] : [])]);
  const taught = offered && mayDelegate(grants, depth);
  return {
    taught,
    refusal: taught ? null : delegationRefusal(mandate, offered, level),
    grantable: offered ? [...grants].filter((grant) => !FLOOR_GRANTS.includes(grant) && (grant !== 'delegate' || mayDelegate(grants, depth - 1))) : [],
  };
}

function delegationRefusal(mandate: Mandate, offered: boolean, level: number): string | undefined {
  if (!offered || (level === 0 && !mandate.grants.has('delegate'))) return undefined;
  // The depth first: it is what a node at the bottom lacks, whatever it holds.
  return mandate.limits.depth <= 0
    ? mandateRefusalText({ level, field: 'limits.depth', asked: 'a child', there: 'no depth left' })
    : missingGrant(level, mandate, 'delegate');
}

/** Why a child's script may not run as it stands (M9). */
export const SCRIPT_PAST_THE_RULES = 'its body is not covered at every level of the effect rules, or an exclusion of the user\'s holds for it, and it would run unsealed';

/** A planner tool no grant reaches is a read, offered to every node. */
const TOOL_GRANTS: readonly (readonly [string, Grant])[] = [
  ...Object.entries(COMMAND_GRANTS).flatMap(([tool, grant]) => (grant ? [[tool, grant] as const] : [])),
  ['submit_plan', 'replan'],
  ['edit_plan', 'replan'],
];

/**
 * The planner tools a child's token leaves out (M6), in one order so the list
 * it is served is the same list on every start: a changed list breaks the
 * prompt cache. A courtesy, read as its session starts: what stops a call is
 * the seam, so a grant lost mid-session is refused with the list unchanged.
 */
export function withheldPlannerTools(mandate: Mandate): string[] {
  return TOOL_GRANTS.filter(([, grant]) => !mandate.grants.has(grant)).map(([tool]) => tool);
}

/** What a node reads of its own authority, at each check (M1). */
export interface NodeAuthority {
  /** How far below the root, which is 0 and where a person remains. */
  readonly depth: number;
  /** The mandate that holds now. `level` is what the root's is read at; a child's does not depend on it. */
  mandate(level: SupervisorLevel): Mandate;
}

/** The root: its settings read as each check asks, the level included, which each caller names. */
export function rootAuthority(settings: () => Omit<RootSettings, 'level'>): NodeAuthority {
  return { depth: 0, mandate: (level) => rootMandate({ ...settings(), level }) };
}
