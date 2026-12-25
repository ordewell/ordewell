import { useEffect, useRef, useState } from 'react';
import type { GlobalRunSettings } from '@ordewell/core';
import {
  keptDelegationBudget, NOT_A_TREE_BUDGET, parseCount, parseTreeBudget, SHAPE_LIMITS, SUBPLANNER_APPLIES, SUBPLANNER_PENDING_HINT, SUGGESTED_TREE_BUDGET,
  TREE_BUDGET_BUYS, TREE_BUDGET_SUGGESTION, TREE_BUDGET_UNIT, treeBudgetField, treeBudgetHint, treeBudgetRefusal, treeBudgetWarning, treeTokens, USE_SUGGESTED_BUDGET,
} from '@ordewell/core/plan-utils';
import type { HostState } from '../chat/hostState';
import { Badge } from '../design/Badge';
import { Button } from '../design/Button';
import { childTasksHint, delegatedTasksHint, depthHint, SUBPLANNERS_HINT } from '../design/runSettings';
import { NumberField, StepField, SwitchField } from './fields';
import type { PhoneSessionHost } from './phoneSessionHost';
import { useSaving } from './useSession';

/** A typed tree budget: the tokens it is, or why it cannot be used. */
function readBudget(text: string): { tokens: number; error: null } | { tokens: null; error: string } {
  const tokens = parseTreeBudget(text);
  const error = tokens === null ? NOT_A_TREE_BUDGET : treeBudgetRefusal(tokens);
  return error === null ? { tokens: tokens!, error } : { tokens: null, error };
}

/** Subplanners in Desktop's words and rules (ADR-0055 D19): one switch, a tree budget of 0 being off. */
export function Subplanners({ host, settings, off }: { host: PhoneSessionHost; settings: NonNullable<HostState['runSettings']>; off: boolean }): JSX.Element {
  const [saving, save] = useSaving(host);
  const [asking, setAsking] = useState(false);
  const [answered, setAnswered] = useState(0);
  const { run, delegationPending } = settings;
  const on = run.delegationTokens > 0;
  const kept = keptDelegationBudget(run);
  const disabled = off || saving;
  const send = (next: Partial<GlobalRunSettings>): Promise<void> => host.handle({ type: 'changeSettings', change: { run: next } });
  const sendNumber = (next: Partial<GlobalRunSettings>): void => save(() => send(next).finally(() => setAnswered((n) => n + 1)));
  // Turned on, here or elsewhere, there is nothing left to ask.
  useEffect(() => { if (on) setAsking(false); }, [on]);
  return (
    <section className="phone-subplanners" aria-label="Subplanners" aria-busy={saving}>
      <SwitchField
        label="Subplanners" mark={<Badge>Experimental</Badge>} checked={on || asking} disabled={disabled} hint={`${SUBPLANNERS_HINT} ${SUBPLANNER_APPLIES}`}
        onChange={(checked) => {
          if (checked) setAsking(true);
          else if (asking) setAsking(false);
          else save(() => send({ delegationTokens: 0 }));
        }}
      />
      {delegationPending && <p className="phone-hint" role="status">{SUBPLANNER_PENDING_HINT}</p>}
      {!on && kept !== null && <p className="phone-hint">Your budget of {treeTokens(kept)} is kept. Turning Subplanners on asks first.</p>}
      {asking && !on && (
        <TurnOn
          kept={kept} disabled={disabled} onCancel={() => setAsking(false)}
          // The computer's question follows (WebviewHandler), and says what turning them on accepts.
          onTurnOn={(delegationTokens) => save(() => send({ delegationTokens }).finally(() => setAsking(false)))}
        />
      )}
      {on && (
        <>
          <SavedBudget answered={answered} value={run.delegationTokens} disabled={disabled} onCommit={(delegationTokens) => sendNumber({ delegationTokens })} />
          <StepField
            label="Maximum depth" value={run.delegationDepth} min={1} max={SHAPE_LIMITS.depth.hard} disabled={disabled}
            hint={depthHint(run.delegationDepth, SHAPE_LIMITS.depth.hard)} onChange={(delegationDepth) => save(() => send({ delegationDepth }))}
          />
          <SavedCount
            label="Delegated tasks per plan" answered={answered} value={run.delegatedTasksPerPlan} max={SHAPE_LIMITS.delegatedTasks.hard} disabled={disabled}
            hint={delegatedTasksHint} onCommit={(delegatedTasksPerPlan) => sendNumber({ delegatedTasksPerPlan })}
          />
          <SavedCount
            label="Tasks per child plan" answered={answered} value={run.tasksPerChildPlan} max={SHAPE_LIMITS.tasksPerPlan.hard} disabled={disabled}
            hint={childTasksHint} onCommit={(tasksPerChildPlan) => sendNumber({ tasksPerChildPlan })}
          />
        </>
      )}
    </section>
  );
}

/** Beside a budget warned of: core's suggestion in one tap. A saved budget is never raised without it. */
function UseSuggested({ budget, disabled, onUse }: { budget: number; disabled: boolean; onUse: (tokens: number) => void }): JSX.Element | null {
  if (treeBudgetWarning(budget) === null) return null;
  // Pressed without taking focus: leaving the box would first send the budget this replaces.
  return (
    <div className="phone-actions">
      <Button disabled={disabled} onMouseDown={(event) => event.preventDefault()} onClick={() => onUse(SUGGESTED_TREE_BUDGET)}>{USE_SUGGESTED_BUDGET}</Button>
    </div>
  );
}

/**
 * The text of a box for a saved number. What someone typed stays until it is
 * sent or given up; anything else follows the computer, the focused box too,
 * so leaving a box nobody typed in sends nothing. `answered` counts the sends
 * that ended: one the computer did not take leaves `saved` as it was.
 */
function useDraft(saved: string, answered: number): { draft: string; typed: () => boolean; type: (text: string) => void; settle: (text: string) => void } {
  const [draft, setDraft] = useState(saved);
  const own = useRef(false);
  useEffect(() => { if (!own.current) setDraft(saved); }, [saved, answered]);
  return {
    draft,
    typed: () => own.current,
    type: (text) => { own.current = true; setDraft(text); },
    settle: (text) => { own.current = false; setDraft(text); },
  };
}

/** The budget of a tree already on. One below the floor, set on the computer, is warned of and left as it is. */
function SavedBudget({ answered, value, disabled, onCommit }: { answered: number; value: number; disabled: boolean; onCommit: (tokens: number) => void }): JSX.Element {
  const saved = treeBudgetField(value);
  const box = useDraft(saved, answered);
  const read = readBudget(box.draft);
  const error = box.draft === saved || box.draft === '' ? null : read.error;
  const commit = (tokens: number): void => {
    box.settle(treeBudgetField(tokens));
    if (tokens !== value) onCommit(tokens);
  };
  return (
    <>
      <NumberField
        label="Tree budget" unit={TREE_BUDGET_UNIT} decimal text={box.draft} disabled={disabled} error={error}
        hint={error === null ? treeBudgetHint(read.tokens ?? value, `Shared by every plan in the tree. ${TREE_BUDGET_BUYS}`) : undefined}
        onText={box.type}
        onDone={() => {
          if (!box.typed()) return;
          if (box.draft === '') box.settle(saved);
          else if (read.tokens !== null) commit(read.tokens);
        }}
      />
      <UseSuggested budget={read.tokens ?? value} disabled={disabled} onUse={commit} />
    </>
  );
}

/** One of the tree's shape limits, refused past its cap as the computer would refuse it. */
function SavedCount({ label, answered, value, max, disabled, hint, onCommit }: {
  label: string; answered: number; value: number; max: number; disabled: boolean; hint: (n: number, hard: number) => string; onCommit: (n: number) => void;
}): JSX.Element {
  const box = useDraft(String(value), answered);
  const counted = parseCount(box.draft, 1);
  const n = counted !== null && counted <= max ? counted : null;
  return (
    <NumberField
      label={label} text={box.draft} disabled={disabled} error={n === null && box.draft !== '' ? `A whole number from 1 to ${max}.` : null}
      hint={hint(n ?? value, max)} onText={box.type}
      onDone={() => {
        if (!box.typed()) return;
        if (box.draft === '') box.settle(String(value));
        else if (n !== null) {
          box.settle(String(n));
          if (n !== value) onCommit(n);
        }
      }}
    />
  );
}

/** A first budget is the user's to confirm: the box offers the suggestion, and nothing is sent until Turn on. */
function TurnOn({ kept, disabled, onCancel, onTurnOn }: { kept: number | null; disabled: boolean; onCancel: () => void; onTurnOn: (tokens: number) => void }): JSX.Element {
  const [text, setText] = useState(treeBudgetField(kept ?? SUGGESTED_TREE_BUDGET));
  const { tokens, error } = readBudget(text);
  return (
    <>
      <p className="phone-hint">{kept === null ? TREE_BUDGET_SUGGESTION : TREE_BUDGET_BUYS}</p>
      <NumberField
        label="Tree budget" unit={TREE_BUDGET_UNIT} decimal text={text} disabled={disabled} error={text === '' ? null : error}
        hint={tokens === null ? undefined : treeBudgetHint(tokens)} onText={setText}
      />
      <UseSuggested budget={tokens ?? 0} disabled={disabled} onUse={(suggested) => setText(treeBudgetField(suggested))} />
      <div className="phone-field phone-actions">
        <Button variant="primary" disabled={disabled || tokens === null} onClick={() => { if (tokens !== null) onTurnOn(tokens); }}>Turn on</Button>
        <Button disabled={disabled} onClick={onCancel}>Cancel</Button>
      </div>
    </>
  );
}
