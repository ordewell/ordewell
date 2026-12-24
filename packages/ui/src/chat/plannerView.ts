import type { DiscoveredModel, TaskModelAssignment } from '@ordewell/core';
import {
  describeRefusedPlannerModel, orderByChoice, plannerCandidates, plannerModelName, plannerModelRefusal, runnerChoice, runnerEntryChoice, unlistedPicks,
  type RunnerChoice,
} from '@ordewell/core/plan-utils';
import { API_PROVIDER_LABELS } from './components/ModelSelector';
import type { RunnerOption } from './components/TaskCard';
import type { HostState } from './hostState';

/*
 * What a surface offers for who plans and what runs, read off the host's
 * state: the chat's panel and the phone's settings show one choice.
 */

/** A row with nothing to say: choosable, no status. */
export const READY_CHOICE: RunnerChoice = runnerChoice({ kind: 'ready' });

export interface PlannerModels {
  /** Everything the planner's source lists, what its planner cannot start included. */
  listed: DiscoveredModel[];
  /** What it can plan with, as listed. */
  offered: DiscoveredModel[];
  /** `offered`, after the saved models its list does not hold. */
  choices: DiscoveredModel[];
  /** The saved ones among `choices` that no list holds. */
  savedUnlisted: string[];
  /** The model saved for the planner; one it cannot start stays, marked, rather than read as unset or another. */
  current: TaskModelAssignment | undefined;
  /** Why that model cannot plan. */
  refused: string | null;
}

/**
 * The planner's own models alone (ADR-0009): a coding agent's are its own
 * catalog's, carrying the variants that make the effort dropdown appear, and
 * a vendor's are its own options, never another configured vendor's, which
 * a pick would pair with this one.
 */
export function plannerModelsOf({ planner, modelsByRunner, modelOptions, modelConfig }: Pick<HostState, 'planner' | 'modelsByRunner' | 'modelOptions' | 'modelConfig'>): PlannerModels {
  const own = plannerCandidates(planner.provider, { modelsByRunner, vendorOptions: modelOptions });
  const listed = own.kind === 'agent' ? own.listed
    // The vendor named beside each model, so the trigger reads "Opus · Anthropic" rather than guessing from the id.
    : own.listed.map((opt): DiscoveredModel => ({
      modelId: opt.id,
      modelLabel: opt.label,
      runnerProvider: opt.apiProvider,
      runnerProviderLabel: opt.apiProvider ? API_PROVIDER_LABELS[opt.apiProvider] : undefined,
      variants: [],
      ...(opt.readsImages !== undefined ? { readsImages: opt.readsImages } : {}),
    }));
  // Of those the runner lists, only what its planner can start: its tasks keep the rest.
  const offered = own.kind === 'agent' ? own.offered : listed;
  const saved = modelConfig?.orchestrator;
  const refusal = planner.runner && saved ? plannerModelRefusal(listed, saved, planner.runner) : undefined;
  // The model saved for this planner that its list does not hold, one the user typed, is a row of its own again.
  const savedUnlisted = saved && !refusal ? unlistedPicks(listed.map((m) => m.modelId), [saved]) : [];
  const label = saved ? listed.find((m) => m.modelId === saved)?.modelLabel ?? saved : '';
  return {
    listed,
    offered,
    choices: [...savedUnlisted.map((id): DiscoveredModel => ({ modelId: id, modelLabel: plannerModelName(planner.provider, id), variants: [] })), ...offered],
    savedUnlisted,
    current: saved ? {
      modelId: saved,
      modelLabel: refusal ? `${label} (cannot plan)` : label,
      thinkingEffort: planner.effort as TaskModelAssignment['thinkingEffort'],
    } : undefined,
    refused: saved && refusal ? describeRefusedPlannerModel(saved, refusal) : null,
  };
}

/**
 * Each coding agent as every picker offers it (ADR-0052), from core's one
 * readiness-to-choice rule, keyed by runner id. The planner list is the one
 * a host sends again after a login, a key or a refresh, so its word wins; a
 * runner with neither a readiness nor a sign-in verdict has nothing to say.
 */
export function runnerChoicesOf({ runnerList, planner }: Pick<HostState, 'runnerList' | 'planner'>): Record<string, RunnerChoice> {
  const byRunner: Record<string, RunnerChoice> = {};
  for (const r of runnerList) {
    if (r.readiness) byRunner[r.id] = runnerEntryChoice({ id: r.id, name: r.displayName, readiness: r.readiness });
  }
  for (const b of planner.backends) {
    if (b.kind !== 'harness') continue;
    const runner = b.runner ?? b.id;
    byRunner[runner] = runnerEntryChoice({
      id: runner, name: b.label, usable: b.usable,
      ...(b.reason ? { reason: b.reason } : {}), ...(b.auth ? { auth: b.auth } : {}), ...(b.readiness ? { readiness: b.readiness } : {}),
    });
  }
  return byRunner;
}

/**
 * A task's Runner options: the choosable first, and a blocked runner named
 * with its status. Only a blocker is said there: the dropdown has no room for
 * a way back, which the Runners pills beside it carry.
 */
export function taskRunnerOptionsOf(runnerList: HostState['runnerList'], choices: Readonly<Record<string, RunnerChoice>>): RunnerOption[] {
  return orderByChoice(runnerList, (r) => choices[r.id] ?? READY_CHOICE).map((r) => {
    const choice = choices[r.id];
    return { id: r.id, displayName: r.displayName, ...(choice?.group === 'blocked' && choice.text ? { blocked: choice.text } : {}) };
  });
}
