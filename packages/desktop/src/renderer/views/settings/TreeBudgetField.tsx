import { useEffect, useState } from 'react';
import { Button } from '@ordewell/ui/design';
import { NOT_A_TREE_BUDGET, parseTreeBudget, SUGGESTED_TREE_BUDGET, TREE_BUDGET_BUYS, TREE_BUDGET_UNIT, treeBudgetField, treeBudgetHint, treeBudgetWarning, USE_SUGGESTED_BUDGET } from '@ordewell/core/plan-utils';

/** The box a tree budget is typed in, in millions of tokens; the caller keeps the text. */
export function TreeBudgetInput({ text, hint, busy, onText, onDone }: {
  text: string;
  hint: string;
  busy?: boolean;
  onText(text: string): void;
  onDone?(): void;
}): JSX.Element {
  return (
    <label className="settings-field">
      <span className="settings-label">Tree budget</span>
      <span className="settings-number">
        <span className="settings-number-unit">
          <input
            type="text"
            inputMode="decimal"
            autoComplete="off"
            spellCheck={false}
            value={text}
            disabled={busy}
            onChange={(event) => onText(event.target.value.replace(/[^\d.,m]/gi, '').slice(0, 20))}
            onKeyDown={(event) => { if (event.key === 'Enter') onDone?.(); }}
            onBlur={() => onDone?.()}
          />
          {' '}{TREE_BUDGET_UNIT}
        </span>
        <span className="settings-hint">{hint}</span>
      </span>
    </label>
  );
}

/** Beside a budget warned of: core's suggestion in one click. A saved budget is never raised without it. */
export function UseSuggestedBudget({ budget, onUse }: { budget: number; onUse(tokens: number): void }): JSX.Element | null {
  if (treeBudgetWarning(budget) === null) return null;
  // Pressed without taking focus: leaving the box would first save the budget this replaces.
  return <Button size="sm" variant="secondary" onMouseDown={(event) => event.preventDefault()} onClick={() => onUse(SUGGESTED_TREE_BUDGET)}>{USE_SUGGESTED_BUDGET}</Button>;
}

/** The budget of a tree already on, sent on Enter or blur; text that is no budget goes back to the one saved. */
export default function TreeBudgetField({ value, busy, onCommit }: { value: number; busy: boolean; onCommit(tokens: number): void }): JSX.Element {
  const [draft, setDraft] = useState(treeBudgetField(value));
  useEffect(() => setDraft(treeBudgetField(value)), [value]);
  const typed = parseTreeBudget(draft);
  const save = (tokens: number): void => {
    setDraft(treeBudgetField(tokens));
    if (tokens !== value) onCommit(tokens);
  };
  return (
    <>
      <TreeBudgetInput
        text={draft}
        busy={busy}
        hint={typed === null ? NOT_A_TREE_BUDGET : treeBudgetHint(typed, `Shared by every plan in the tree. ${TREE_BUDGET_BUYS}`)}
        onText={setDraft}
        onDone={() => save(typed ?? value)}
      />
      <UseSuggestedBudget budget={typed ?? value} onUse={save} />
    </>
  );
}
