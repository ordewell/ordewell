import { Fragment } from 'react';
import type { Escalation, EscalationOption, EscalationOptionId } from '@ordewell/core';

/**
 * The plain-words guide an escalation may carry (#505), drawn in pieces so
 * the item puts each where its own layout wants it. An older daemon sends no
 * guide, and the item then draws none of these.
 */
export type Guide = NonNullable<Escalation['guide']>;

export function isRecommended(guide: Guide | undefined, option: EscalationOptionId): boolean {
  return guide?.recommended.option === option;
}

/** The small tag on the recommended option's button. */
export function RecommendedTag(): JSX.Element {
  return <span className="needs-guide-tag">Recommended</span>;
}

/** Why it stopped and what it waits for. */
export function GuideWhy({ guide }: { guide: Guide }): JSX.Element {
  return <p className="needs-guide-why">{guide.why}</p>;
}

/** The recommendation and its reason, or why none is made; the recommended button is described by it. */
export function GuideRecommended({ guide, options, id }: { guide: Guide; options: readonly EscalationOption[]; id: string }): JSX.Element {
  const picked = options.find((o) => o.id === guide.recommended.option);
  return (
    <p id={id} className="needs-guide-recommended">
      {picked
        ? <><strong>Recommended: {picked.label}.</strong> {guide.recommended.reason}</>
        : <><strong>No recommendation.</strong> {guide.recommended.reason}</>}
    </p>
  );
}

/** What each offered option does, behind a native disclosure: keyboard-operable with no script. */
export function GuideEffects({ guide, options }: { guide: Guide; options: readonly EscalationOption[] }): JSX.Element | null {
  const described = options.filter((o) => guide.effects[o.id]);
  if (described.length === 0) return null;
  return (
    <details className="needs-guide-effects">
      <summary>What each choice does</summary>
      <dl>
        {described.map((o) => (
          <Fragment key={o.id}>
            <dt>{o.label}</dt>
            <dd>{guide.effects[o.id]}</dd>
          </Fragment>
        ))}
      </dl>
    </details>
  );
}

/** Whether the run carries on by itself once this is answered. */
export function GuideAfterwards({ guide }: { guide: Guide }): JSX.Element {
  return <p className="needs-guide-afterwards" data-by-itself={guide.afterwards.byItself}>{guide.afterwards.text}</p>;
}
