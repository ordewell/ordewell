import { useState } from 'react';
import { Badge, Button } from '@ordewell/ui/design';
import type { GlobalRunSettings } from '@ordewell/core';
import { DELEGATION_NETWORK_RISK, keptDelegationBudget, NOT_A_TREE_BUDGET, parseTreeBudget, plural, SHAPE_LIMITS, SUBPLANNER_ACCOUNTING, SUBPLANNER_APPLIES, SUBPLANNER_CHILD, SUBPLANNER_PENDING_HINT, SUGGESTED_TREE_BUDGET, TREE_BUDGET_BUYS, TREE_BUDGET_SUGGESTION, treeBudgetField, treeBudgetHint, treeTokens } from '@ordewell/core/plan-utils';
import NumberField from './NumberField';
import TreeBudgetField, { TreeBudgetInput, UseSuggestedBudget } from './TreeBudgetField';

/**
 * Subplanners (ADR-0055 D19, ADR-0056 M9): one switch, a tree budget of 0 being off.
 * Turning off writes only the budget, so the daemon keeps it and the tree's
 * shape for next time. Turning on asks first, and a first budget is the
 * user's to confirm: the box offers core's suggestion, and nothing is saved
 * until Turn on.
 */
export function Subplanners({ run, pending, busy, onChange }: {
  run: GlobalRunSettings;
  /** Whether a change still waits for the user's next message to reach the open session's planner. */
  pending: boolean;
  busy: boolean;
  onChange(change: Partial<GlobalRunSettings>): Promise<void>;
}): JSX.Element {
  const [asking, setAsking] = useState(false);
  const on = run.delegationTokens > 0;
  return (
    <>
      <label className="settings-toggle">
        <input
          type="checkbox"
          checked={on || asking}
          disabled={busy}
          onChange={(event) => {
            if (event.target.checked) setAsking(true);
            else if (asking) setAsking(false);
            else void onChange({ delegationTokens: 0 });
          }}
        />
        <span className="settings-toggle-label">Subplanners <Badge tone="neutral">Experimental</Badge></span>
        <span className="settings-hint">A plan&apos;s task may be handed to a subplanner, which plans and runs a child plan of its own.</span>
        <span className="settings-hint">{SUBPLANNER_APPLIES}</span>
        {pending && <span className="settings-hint" role="status">{SUBPLANNER_PENDING_HINT}</span>}
        {!on && keptDelegationBudget(run) !== null && (
          <span className="settings-hint">Your budget of {treeTokens(run.delegationBudget)} is kept. Turning Subplanners on asks first.</span>
        )}
      </label>
      {asking && !on && (
        <TurnOn
          kept={keptDelegationBudget(run)}
          onCancel={() => setAsking(false)}
          onTurnOn={(delegationTokens) => { void onChange({ delegationTokens }).finally(() => setAsking(false)); }}
        />
      )}
      {on && (
        <div className="settings-subplanners">
          <TreeBudgetField value={run.delegationTokens} busy={busy} onCommit={(delegationTokens) => { void onChange({ delegationTokens }); }} />
          <NumberField
            label="Maximum depth"
            value={run.delegationDepth}
            min={1}
            max={SHAPE_LIMITS.depth.hard}
            busy={busy}
            hint={(n) => `Child plans may open up to ${plural(n, 'level', 'levels')} below your plan, at most ${SHAPE_LIMITS.depth.hard}.`}
            onCommit={(delegationDepth) => { void onChange({ delegationDepth }); }}
          />
          <NumberField
            label="Delegated tasks per plan"
            value={run.delegatedTasksPerPlan}
            min={1}
            max={SHAPE_LIMITS.delegatedTasks.hard}
            busy={busy}
            hint={(n) => `Any one plan may hand up to ${plural(n, 'task', 'tasks')} to subplanners, at most ${SHAPE_LIMITS.delegatedTasks.hard}.`}
            onCommit={(delegatedTasksPerPlan) => { void onChange({ delegatedTasksPerPlan }); }}
          />
          <NumberField
            label="Tasks per child plan"
            value={run.tasksPerChildPlan}
            min={1}
            max={SHAPE_LIMITS.tasksPerPlan.hard}
            busy={busy}
            hint={(n) => `A child plan may hold up to ${plural(n, 'task', 'tasks')}, at most ${SHAPE_LIMITS.tasksPerPlan.hard}. Your own plan has no such limit.`}
            onCommit={(tasksPerChildPlan) => { void onChange({ tasksPerChildPlan }); }}
          />
        </div>
      )}
    </>
  );
}

/** The confirmation CONTEXT.md's Delegation entry asks for: what a subplanner may do unread, and how the budget is counted. */
function TurnOn({ kept, onCancel, onTurnOn }: { kept: number | null; onCancel(): void; onTurnOn(tokens: number): void }): JSX.Element {
  const [typed, setTyped] = useState(treeBudgetField(SUGGESTED_TREE_BUDGET));
  const [held, setHeld] = useState(kept);
  const tokens = held ?? parseTreeBudget(typed);
  return (
    <div className="settings-confirm settings-subplanners-confirm" role="group" aria-label="Turn Subplanners on">
      <span className="settings-confirm-text">Turn Subplanners on?</span>
      <p className="settings-hint">{SUBPLANNER_CHILD} {DELEGATION_NETWORK_RISK}</p>
      <p className="settings-hint">{SUBPLANNER_ACCOUNTING}</p>
      <p className="settings-hint">{held === null ? TREE_BUDGET_SUGGESTION : TREE_BUDGET_BUYS}</p>
      {held === null
        ? <TreeBudgetInput text={typed} hint={tokens === null ? NOT_A_TREE_BUDGET : treeBudgetHint(tokens)} onText={setTyped} />
        : <p className="settings-hint">{treeBudgetHint(held)}</p>}
      <UseSuggestedBudget budget={tokens ?? 0} onUse={(suggested) => { if (held === null) setTyped(treeBudgetField(suggested)); else setHeld(suggested); }} />
      <div className="settings-confirm-actions">
        <Button size="sm" variant="primary" disabled={tokens === null} onClick={() => { if (tokens !== null) onTurnOn(tokens); }}>Turn on</Button>
        <Button size="sm" variant="ghost" onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  );
}
