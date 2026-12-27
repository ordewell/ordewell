import { uiText } from '@ordewell/core/plan-utils';
import { useEffect, useRef, useState } from 'react';
import type { GlobalRunSettings } from '@ordewell/core';
import {
  DEPTH_LIMIT, keptDelegationBudget, NOT_A_TREE_BUDGET, parseTreeBudget, SUBPLANNER_APPLIES, SUBPLANNER_PENDING_HINT, SUGGESTED_TREE_BUDGET,
  TREE_BUDGET_BUYS, TREE_BUDGET_SUGGESTION, TREE_BUDGET_UNIT, treeBudgetField, treeBudgetHint, treeBudgetRefusal, treeBudgetWarning, treeTokens, USE_SUGGESTED_BUDGET,
} from '@ordewell/core/plan-utils';
import type { HostState } from '../chat/hostState';
import { Badge } from '../design/Badge';
import { Button } from '../design/Button';
import { depthHint, SUBPLANNERS_HINT } from '../design/runSettings';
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
  // Apart: leaving the box is what sends its number, so the tap that left it is on another control, and must find it on.
  const [, saveNumber] = useSaving(host);
  const [asking, setAsking] = useState(false);
  const [answered, setAnswered] = useState(0);
  const { run, delegationPending } = settings;
  const on = run.delegationTokens > 0;
  const kept = keptDelegationBudget(run);
  const disabled = off || saving;
  const send = (next: Partial<GlobalRunSettings>): Promise<void> => host.handle({ type: 'changeSettings', change: { run: next } });
  const sendNumber = (next: Partial<GlobalRunSettings>): void => saveNumber(() => send(next).finally(() => setAnswered((n) => n + 1)));
  // Turned on, here or elsewhere, there is nothing left to ask.
  useEffect(() => { if (on) setAsking(false); }, [on]);
  return (
    <section className="phone-subplanners" aria-label="Subplanners" aria-busy={saving}>
      <SwitchField
        label="Subplanners" mark={<Badge>{uiText("Experimental")}</Badge>} checked={on || asking} disabled={disabled} hint={`${SUBPLANNERS_HINT} ${SUBPLANNER_APPLIES}`}
        onChange={(checked) => {
          if (checked) setAsking(true);
          else if (asking) setAsking(false);
          else save(() => send({ delegationTokens: 0 }));
        }}
      />
      {delegationPending && <p className="phone-hint" role="status">{SUBPLANNER_PENDING_HINT}</p>}
      {!on && kept !== null && <p className="phone-hint">{uiText("Your budget of")} {treeTokens(kept)} {uiText("is kept. Turning Subplanners on asks first.")}</p>}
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
            label={uiText("Maximum depth")} value={run.delegationDepth} min={1} max={DEPTH_LIMIT.hard} disabled={disabled}
            hint={depthHint(run.delegationDepth, DEPTH_LIMIT.hard)} onChange={(delegationDepth) => save(() => send({ delegationDepth }))}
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
        label={uiText("Tree budget")} unit={TREE_BUDGET_UNIT} decimal text={box.draft} disabled={disabled} error={error}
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

/** A first budget is the user's to confirm: the box offers the suggestion, and nothing is sent until Turn on. */
function TurnOn({ kept, disabled, onCancel, onTurnOn }: { kept: number | null; disabled: boolean; onCancel: () => void; onTurnOn: (tokens: number) => void }): JSX.Element {
  const [text, setText] = useState(treeBudgetField(kept ?? SUGGESTED_TREE_BUDGET));
  const { tokens, error } = readBudget(text);
  return (
    <>
      <p className="phone-hint">{kept === null ? TREE_BUDGET_SUGGESTION : TREE_BUDGET_BUYS}</p>
      <NumberField
        label={uiText("Tree budget")} unit={TREE_BUDGET_UNIT} decimal text={text} disabled={disabled} error={text === '' ? null : error}
        hint={tokens === null ? undefined : treeBudgetHint(tokens)} onText={setText}
      />
      <UseSuggested budget={tokens ?? 0} disabled={disabled} onUse={(suggested) => setText(treeBudgetField(suggested))} />
      <div className="phone-field phone-actions">
        <Button variant="primary" disabled={disabled || tokens === null} onClick={() => { if (tokens !== null) onTurnOn(tokens); }}>{uiText("Turn on")}</Button>
        <Button disabled={disabled} onClick={onCancel}>{uiText("Cancel")}</Button>
      </div>
    </>
  );
}
