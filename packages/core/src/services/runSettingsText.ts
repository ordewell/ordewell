import type { SupervisorLevel } from '../models/Execution';
import type { TokenLimit } from '../models/TokenLimit';
import type { GlobalRunSettings } from './SettingsService';
import { MIN_DELEGATED_TOKENS, SUGGESTED_LIMIT } from './runSettingsDefaults';

export { SUGGESTED_LIMIT };

/** How every surface words the run settings (ADR-0030), so they all say the same thing. */

export const SUPERVISOR_LEVEL_LABEL: Record<SupervisorLevel, string> = { off: 'Off', watch: 'Watch', act: 'Act' };

/** The wake-up rate guard's pause as Settings shows it: its end in the reader's own clock. */
export const supervisorPausedLine = (until: number): string =>
  `Paused by its wake-up rate guard until ${new Date(until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;

export const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
const onOff = (value: boolean): string => (value ? 'on' : 'off');

export const supervisorSummary = (run: GlobalRunSettings): string =>
  `Supervisor: ${SUPERVISOR_LEVEL_LABEL[run.supervisorLevel]}, ${plural(run.supervisorRetryLimit, 'retry', 'retries')} per task, ${plural(run.wakeUpReadBudget, 'read', 'reads')} per wake-up`;
export const automergeSummary = (run: GlobalRunSettings): string => `Merge automatically (gates, end of run): ${onOff(run.mergeAtGatesAutomatically)}`;
export const PLANNED_WITH_LABEL = 'Planned-with line in commits Ordewell writes';
export const trailerSummary = (run: GlobalRunSettings): string => `${PLANNED_WITH_LABEL}: ${onOff(run.plannedWithTrailer)}`;
export const autorunSummary = (run: GlobalRunSettings): string => `Autorun: ${onOff(run.autorun)}`;
export const TASK_CONNECTORS_LABEL = 'Let tasks use my claude.ai connectors';
// Names no subplanner: a surface that offers no delegation says nothing of one (ADR-0056 M9).
export const TASK_CONNECTORS_HINT = 'When on, Claude Code tasks load your claude.ai connectors, such as mail and documents. Your planner always does.';
export const taskConnectorsSummary = (run: GlobalRunSettings): string => `${TASK_CONNECTORS_LABEL}: ${onOff(run.tasksUseClaudeAiConnectors)}`;
/**
 * What the Parallel limit counts, on every surface (ADR-0059 L1). `subplanners`:
 * whether the surface offers delegation; one that does not says nothing of a
 * subplanner (ADR-0056 M9).
 */
const parallelCounts = (subplanners: boolean): string =>
  subplanners
    ? "Its subplanners' tasks count too; their planning and scripts that only wait outside the checkout don't."
    : "Scripts that only wait outside the checkout don't count.";
export const parallelScope = (subplanners: boolean): string => `${parallelCounts(subplanners)} Each run has its own limit.`;
export const parallelHint = (limit: number, subplanners: boolean): string =>
  `Up to ${limit} task${limit === 1 ? '' : 's'} at once in each run. ${parallelCounts(subplanners)}`;
export const delegationSummary = (run: GlobalRunSettings): string => `Subplanners: ${onOff(run.delegationTokens > 0)}`;

/** How far down subplanners may open their own (ADR-0055 D19), which holds while delegation is on and is kept while it is off. */
export const delegationDepthSummary = (run: GlobalRunSettings): string =>
  `Depth: up to ${plural(run.delegationDepth, 'level', 'levels')} below your plan`;

/**
 * What turning Subplanners on writes: the limit the person chose last, no limit
 * included, or {@link SUGGESTED_LIMIT} where they chose none, so nobody has to type a
 * number. Every surface asks before it sends this (ADR-0056 M9).
 */
export const turnSubplannersOn = (run: Pick<GlobalRunSettings, 'delegationBudget' | 'delegationUnlimited'>): Partial<GlobalRunSettings> =>
  run.delegationUnlimited ? { delegationUnlimited: true } : { delegationTokens: run.delegationBudget > 0 ? run.delegationBudget : SUGGESTED_LIMIT };

/** Delegation's kill switch (ADR-0055 D21): `0` takes it out of a build, and the daemon tells its surfaces so. */
export const DELEGATION_ENV = 'ORDEWELL_DELEGATION';

/** What a switch reads of the place it runs in, so a test can put it anywhere. */
export interface DelegationPlace {
  /** The variable's value, as this process has it. */
  env: string | undefined;
  /** Where this module runs from; null where nothing can say, as in a webview. */
  moduleDir: string | null;
  exists(path: string): boolean;
}

/**
 * Whether delegation is offered here: in every build, unless the kill switch
 * `ORDEWELL_DELEGATION=0` is set (ADR-0055 D21). Offered is not on: the
 * user's setting says that, on by default, and 0 for who switched it off.
 * Where it runs no longer counts. Read at each call, so a test can set the variable.
 */
export function delegationOffered(place: DelegationPlace = placeHere(DELEGATION_ENV)): boolean {
  return place.env !== '0';
}

/**
 * Whether a variable set to `1` counts here: only in a build run from a git
 * checkout of this repository. An installed package sits under `node_modules`,
 * however that project is kept, and a packaged extension has no checkout above
 * it, so a variable a user can set in a shell reaches nothing from a package.
 */
function checkoutSwitchedOn({ env, moduleDir, exists }: DelegationPlace): boolean {
  if (env !== '1' || moduleDir === null) return false;
  const parts = moduleDir.split(/[\\/]/);
  if (parts.includes('node_modules')) return false;
  const packages = parts.lastIndexOf('packages');
  if (packages < 1) return false;
  const root = parts.slice(0, packages).join('/');
  return exists(`${root}/.git`) && exists(`${root}/packages/core/package.json`);
}

/** This module's directory, by the build's own means; `fs` comes from the process so a webview, which bundles this file, imports none. */
function placeHere(variable: string): DelegationPlace {
  const fs = typeof process === 'undefined' ? undefined : process.getBuiltinModule?.('fs');
  if (!fs) return { env: undefined, moduleDir: null, exists: () => false };
  const file = typeof __filename !== 'undefined' ? __filename : new URL(
    // @ts-expect-error - import.meta is only valid under an ESM module setting; see builtinSkills.ts
    (import.meta as { url: string }).url,
  ).pathname;
  return { env: process.env[variable], moduleDir: file.replace(/[\\/][^\\/]*$/, ''), exists: (path) => fs.existsSync(path) };
}

/** What turns containers on where they may be turned on at all (ADR-0059 L5). */
export const CONTAINERS_ENV = 'ORDEWELL_CONTAINERS';

/**
 * Whether the `containers` setting is read at all. Containers are held out of
 * a published build, as delegation once was (ADR-0055 D21), by a test of a
 * git checkout and their own variable: the container review's findings are not
 * all closed, and a setting a user can type must not promise an isolation this
 * build does not yet prove. Read at call time, so a test can set the variable.
 */
export function containersOffered(place: DelegationPlace = placeHere(CONTAINERS_ENV)): boolean {
  return checkoutSwitchedOn(place);
}

export const ACT_RISK = 'Tasks it adds run too, ops tasks included, which can act on real systems unattended.';
/** Said on a first screen while the level is Full: what a goal typed there leads to asks for no permission. */
export const FULL_AUTONOMY = 'Autonomy is Full. Agents work without permission prompts.';
export const AUTORUN_RISK = 'Plans start without review, ops tasks included, which can act on real systems unattended. In Full the planner may start anything, script tasks included, and nobody is asked.';
/** Who approves and reads a subplanner's plan. {@link DELEGATION_RISK} opens with it, so a surface shows one or the other. */
export const SUBPLANNER_CHILD = 'A subplanner plans in Act with autorun: it approves and runs its own plan, and no person reads it.';
/** What turning delegation on accepts below the root, as Act and autorun accept it at the root (ADR-0056 M9). A container is not named as a remedy: only its own setting runs one, a child's tasks included (ADR-0059). */
/** What a subplanner's tasks may reach (ADR-0056 M9), apart from the containers sentence, for a surface that offers no containers setting. */
export const DELEGATION_NETWORK_RISK = 'A subplanner\'s change tasks keep their usual network access, so an instruction injected into something it read can become a plan that runs with that network. In Full with autorun its scripts, like your planner\'s, may push, open a pull request and act on real systems before any check has read the work, and nobody is asked.';
export const DELEGATION_RISK = `${SUBPLANNER_CHILD} ${DELEGATION_NETWORK_RISK} Its tasks run in a container only with the containers setting, which is opt-in.`;

/**
 * `changes` as the one rule of every writer of a run setting, the file and a
 * session's copy, settles them against what is `held`. The limit that turns
 * delegation on is kept as the user's (`GlobalRunSettings.delegationBudget`),
 * off keeps what was kept, and a kept budget named in `changes` is never
 * overridden. No limit is a choice of its own: chosen, it turns delegation on
 * with a number beside it that only says so, for a client that knows no such
 * choice, and a number chosen after it takes it back.
 */
export function rememberDelegationBudget<T extends Partial<GlobalRunSettings>>(changes: T, held?: Pick<GlobalRunSettings, 'delegationTokens' | 'delegationBudget'>): T {
  const settled = { ...changes };
  if (settled.delegationUnlimited === true && settled.delegationTokens === undefined && !((held?.delegationTokens ?? 0) > 0)) {
    settled.delegationTokens = held && held.delegationBudget > 0 ? held.delegationBudget : SUGGESTED_LIMIT;
  }
  const chosen = settled.delegationTokens ?? 0;
  if (chosen <= 0) return settled;
  settled.delegationUnlimited ??= false;
  // The number beside no limit is nobody's choice, so it is not kept as one.
  if (!settled.delegationUnlimited) settled.delegationBudget ??= chosen;
  return settled;
}

/** What the Subplanners setting tells a user on every surface (ADR-0055, ADR-0056): where delegated work stops, and what runs unread. */
export const SUBPLANNER_SCOPE = 'Lets a plan hand a separable part of its goal to a subplanner on its own branch, within a mandate it cannot widen.';
/** What turning it off does to a subplanner that already works (ADR-0056 M10). */
export const SUBPLANNER_AT_WORK = 'A subplanner already at work finishes what it is running, then ends.';
/** When a change of the setting reaches a planner, and which one (ADR-0055 D21, ADR-0030), and what off does to work under way. */
export const SUBPLANNER_APPLIES = `Changes to Subplanners reach this session with your next message, and new sessions; other open ones keep theirs. Turned off: ${SUBPLANNER_AT_WORK[0].toLowerCase()}${SUBPLANNER_AT_WORK.slice(1)}`;
/** What a surface says while a change of it waits for that message (`delegationPending`). */
export const SUBPLANNER_PENDING = 'applies with your next message';
export const SUBPLANNER_PENDING_HINT = `Your change ${SUBPLANNER_PENDING}.`;

/** Below this a subplanner may meet its limit in its planning or its first few tasks, and a surface warns (ADR-0055 D19). */
const LOW_LIMIT = 30_000_000;

const MILLION = 1_000_000;
/** From here a number typed as millions is a full count of tokens: as millions it would be a hundred billion of them. */
const FULL_COUNT_FROM = 100_000;
const inMillions = (tokens: number): string => (tokens / MILLION).toLocaleString('en-US', { maximumFractionDigits: 6 });

/** A limit as every surface words it: in millions, or as a plain count where that would read as nothing. */
export const limitTokens = (tokens: number): string =>
  tokens < 10_000 ? plural(tokens, 'token', 'tokens').replace(/^\d+/, tokens.toLocaleString('en-US')) : `${inMillions(tokens)}M tokens`;

/** The one row every surface shows while Subplanners is on: this name, the limit, then the two choices in this order. */
export const LIMIT_LABEL = 'Limit for each subplanner';
export const CHANGE_LIMIT = 'Change';
export const NO_LIMIT = 'No limit';
export const limitLine = (limit: TokenLimit): string => `${LIMIT_LABEL}: ${limit === null ? 'none' : limitTokens(limit)}`;

/** What a surface says of a limit a subplanner may meet too soon; null for none, or one big enough. */
export function limitWarning(limit: TokenLimit): string | null {
  return limit !== null && limit < LOW_LIMIT ? `Under ${limitTokens(LOW_LIMIT)}, a subplanner may stop to ask you before it gets much done.` : null;
}

/** Under that row: what the limit does, or what having none can cost. */
export function limitHint(limit: TokenLimit): string {
  if (limit === null) return 'With a paid API key, this can get expensive.';
  return ["Covers it and everything it starts. When it's reached, work pauses and Ordewell asks you.", limitWarning(limit)].filter(Boolean).join(' ');
}

/** Beside a field that takes a limit: what its number counts. */
export const LIMIT_UNIT = 'million tokens';
/** Under such a field, where its text is no number. */
export const NOT_A_LIMIT = 'A number of millions, such as 200 or 7.5.';

/** A saved limit as such a field shows it: text {@link parseLimit} reads back as that very limit. */
export const limitField = (tokens: number): string =>
  tokens >= FULL_COUNT_FROM * MILLION ? String(tokens) : (tokens / MILLION).toFixed(6).replace(/\.?0+$/, '');

/** `text`, a plain decimal number of millions, as tokens; null for anything else, a part of a token included. */
function millions(text: string): number | null {
  if (!/^(\d+(\.\d{1,6})?|\.\d{1,6})$/.test(text)) return null;
  const n = Number(text);
  return n > 0 && n < FULL_COUNT_FROM ? Math.round(n * MILLION) : null;
}

/**
 * A limit typed in a field that reads "million tokens": `200` or `7.5`,
 * an `M` after it or not. A number that could only be a full count is one, so
 * 200000000 is 200 million tokens and never 200 trillion. A comma groups a full
 * count or stands for the decimal point; where it could be either, as in
 * `1,500`, this answers null and the field asks again.
 */
export function parseLimit(typed: string): number | null {
  const text = typed.trim().replace(/m$/i, '');
  const count = /^[1-9]\d{0,2}(,\d{3})+$/.test(text) ? text.replace(/,/g, '') : text;
  if (text === typed.trim() && /^\d+$/.test(count) && Number(count) >= FULL_COUNT_FROM) {
    return Number.isSafeInteger(Number(count)) ? Number(count) : null;
  }
  return count === text ? millions(/^\d+,\d+$/.test(text) ? text.replace(',', '.') : text) : null;
}

/** Why a chosen limit is refused: one kept from before is only warned of (ADR-0055 D19). */
export function limitRefusal(limit: number): string | null {
  return limit < MIN_DELEGATED_TOKENS ? `At least ${limitTokens(MIN_DELEGATED_TOKENS)}: with less, a subplanner cannot plan.` : null;
}

/** A typed limit: the tokens it is, or why it cannot be used. */
export function readLimit(typed: string): { tokens: number; error: null } | { tokens: null; error: string } {
  const tokens = parseLimit(typed);
  if (tokens === null) return { tokens, error: NOT_A_LIMIT };
  const error = limitRefusal(tokens);
  return error === null ? { tokens, error } : { tokens: null, error };
}

/** `on`/`off` as a switch's value; null for anything else. */
export function parseSwitch(arg: string): boolean | null {
  return arg === 'on' ? true : arg === 'off' ? false : null;
}

/** The command line's word for no limit, in and out. */
export const NO_LIMIT_WORD = 'no-limit';

/**
 * What a delegation setting typed on the command line writes: `off`, no limit,
 * or a limit; null for anything else. A plain number stays a count of
 * tokens, since scripts pass one, and only an `M` makes it millions: `200M`.
 */
export function parseDelegation(arg: string): Partial<GlobalRunSettings> | null {
  if (arg === 'off') return { delegationTokens: 0 };
  if (arg === NO_LIMIT_WORD) return { delegationUnlimited: true };
  const delegationTokens = /m$/i.test(arg) ? millions(arg.slice(0, -1)) : parseCount(arg, 1);
  return delegationTokens === null ? null : { delegationTokens };
}

/** A whole number at least `min`, as typed; null for anything else. */
export function parseCount(arg: string | undefined, min: number): number | null {
  if (arg === undefined || !/^\d+$/.test(arg)) return null;
  const n = Number(arg);
  return n >= min ? n : null;
}
