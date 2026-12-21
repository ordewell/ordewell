import type { SupervisorLevel } from '../models/Execution';
import type { GlobalRunSettings } from './SettingsService';

/** How every surface words the run settings (ADR-0030), so they all say the same thing. */

export const SUPERVISOR_LEVEL_LABEL: Record<SupervisorLevel, string> = { off: 'Off', watch: 'Watch', act: 'Act' };

/** The wake-up rate guard's pause as Settings shows it: its end in the reader's own clock. */
export const supervisorPausedLine = (until: number): string =>
  `Paused by its wake-up rate guard until ${new Date(until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
const onOff = (value: boolean): string => (value ? 'on' : 'off');

export const supervisorSummary = (run: GlobalRunSettings): string =>
  `Supervisor: ${SUPERVISOR_LEVEL_LABEL[run.supervisorLevel]}, ${plural(run.supervisorRetryLimit, 'retry', 'retries')} per task, ${plural(run.wakeUpReadBudget, 'read', 'reads')} per wake-up`;
export const automergeSummary = (run: GlobalRunSettings): string => `Merge automatically (gates, end of run): ${onOff(run.mergeAtGatesAutomatically)}`;
export const PLANNED_WITH_LABEL = 'Planned-with line in commits Ordewell writes';
export const trailerSummary = (run: GlobalRunSettings): string => `${PLANNED_WITH_LABEL}: ${onOff(run.plannedWithTrailer)}`;
export const autorunSummary = (run: GlobalRunSettings): string => `Autorun: ${onOff(run.autorun)}`;
export const delegationSummary = (run: GlobalRunSettings): string =>
  `Delegation: ${run.delegationTokens > 0 ? `on, ${run.delegationTokens} tokens for a tree` : run.delegationBudget > 0 ? `off, ${run.delegationBudget} tokens kept for a tree` : 'off'}`;

/** The tree's shape limits (ADR-0055 D19), which hold while delegation is on and are kept while it is off. */
export const treeShapeSummary = (run: GlobalRunSettings): string =>
  `Tree shape: up to ${plural(run.delegationDepth, 'level', 'levels')} below the root, ${plural(run.delegatedTasksPerPlan, 'delegated task', 'delegated tasks')} per plan, ${plural(run.tasksPerChildPlan, 'task', 'tasks')} per child plan`;

/** The budget turning delegation on again takes, or null where the user has entered none and must. */
export const keptDelegationBudget = (run: GlobalRunSettings): number | null => (run.delegationBudget > 0 ? run.delegationBudget : null);

/** Delegation's kill switch (ADR-0055 D21): `0` takes it out of a build; the surfaces' own gate still reads `1` (see {@link DELEGATION_OFFERED}). */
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
 * `ORDEWELL_DELEGATION=0` is set (ADR-0055 D21). Offered turns nothing on:
 * the user's delegation budget does, 0 by default, so a session stays flat
 * until they set one and confirm it. Where it runs no longer counts. Read at
 * each call, so a test can set the variable.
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

/**
 * Whether a surface shows the delegation setting and a tree's views: still
 * the old build switch, `ORDEWELL_DELEGATION=1` in a checkout, until each
 * surface reads its daemon's `delegationOffered` instead (ADR-0055 D21's
 * History). Core never reads it: a session asks {@link delegationOffered}.
 */
export const DELEGATION_OFFERED = checkoutSwitchedOn(placeHere(DELEGATION_ENV));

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
export const AUTORUN_RISK = 'Plans start without review, ops tasks included, which can act on real systems unattended. In Full nobody is asked at all: the planner may start anything, script tasks included, from a plan no person read.';
/** What turning delegation on accepts below the root, as Act and autorun accept it at the root (ADR-0056 M9). A container is not named as a remedy: only its own setting runs one, a child's tasks included (ADR-0059). */
/** What a subplanner's tasks may reach (ADR-0056 M9), apart from the containers sentence, for a surface that offers no containers setting. */
export const DELEGATION_NETWORK_RISK = 'A subplanner\'s change tasks keep the network they have in a flat run, so an instruction injected into something a subplanner read can become a plan nobody read, and run with that network.';
export const DELEGATION_RISK = `A subplanner approves and runs its own plan, and no person reads it. ${DELEGATION_NETWORK_RISK} Delegation starts no container of its own: containers are opt-in, and only that setting runs a child's tasks in one.`;

/**
 * `changes` with the budget it turns delegation on at also kept as the user's
 * (see `GlobalRunSettings.delegationBudget`). Off keeps what was kept, and a
 * budget named in `changes` is never overridden. Every writer of a run
 * setting — the file, a session's copy — goes through this one rule.
 */
export function rememberDelegationBudget<T extends Partial<GlobalRunSettings>>(changes: T): T {
  if (changes.delegationBudget !== undefined || !((changes.delegationTokens ?? 0) > 0)) return changes;
  return { ...changes, delegationBudget: changes.delegationTokens };
}

/** What the Subplanners setting tells a user on every surface (ADR-0055, ADR-0056): where delegated work stops, how it is counted, and what runs unread. */
export const SUBPLANNER_SCOPE = 'Lets a plan hand a separable part of its goal to a subplanner working on its own branch. A subplanner stays inside the mandate it is given and cannot widen it; this setting grants nothing else.';
export const SUBPLANNER_ACCOUNTING = 'The budget is one allowance of tokens for the whole tree, counted approximately from what runners report: usage arrives after a call, so a tree can pass it a little.';
export const SUBPLANNER_CHILD = 'A subplanner plans in Act with autorun: it approves and runs its own plan, and no person reads it. You confirm once, when you turn Subplanners on.';

/** `on`/`off` as a switch's value; null for anything else. */
export function parseSwitch(arg: string): boolean | null {
  return arg === 'on' ? true : arg === 'off' ? false : null;
}

/** A delegation setting as typed: `off`, which is 0, or the tree's budget in tokens; null for anything else. */
export function parseDelegation(arg: string): number | null {
  return arg === 'off' ? 0 : parseCount(arg, 1);
}

/** A whole number at least `min`, as typed; null for anything else. */
export function parseCount(arg: string | undefined, min: number): number | null {
  if (arg === undefined || !/^\d+$/.test(arg)) return null;
  const n = Number(arg);
  return n >= min ? n : null;
}
