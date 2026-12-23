import React from 'react';
import type { Escalation, EscalationOption, EscalationOptionId } from '@ordewell/core';

/** The guide as an escalation carries it; core keeps the shape, and this package follows it. */
export type EscalationGuide = NonNullable<Escalation['guide']>;

/**
 * The plain-words guide an escalation may carry (#505), drawn in pieces so a
 * surface puts each where its own layout wants it: the why line first, the
 * options with the recommended one tagged, then what each choice does and
 * whether the run goes on by itself. An older daemon sends no guide, and a
 * surface then draws none of these.
 */

/** The small tag on the recommended option's button. */
export function RecommendedTag(): React.ReactElement {
  return <span className="escalation-guide-tag">Recommended</span>;
}

/** Whether the guide recommends this option. */
export function isRecommended(guide: EscalationGuide | undefined, option: EscalationOptionId): boolean {
  return guide?.recommended.option === option;
}

/** Why it stopped and what it waits for. */
export function GuideWhy({ guide }: { guide: EscalationGuide }): React.ReactElement {
  return <p className="escalation-guide-why">{guide.why}</p>;
}

/**
 * The recommendation and its reason, or why none is made. The recommended
 * button is described by this line, so a screen reader hears the reason with it.
 */
export function GuideRecommended({ guide, options, id }: { guide: EscalationGuide; options: readonly EscalationOption[]; id: string }): React.ReactElement {
  const picked = options.find((o) => o.id === guide.recommended.option);
  return (
    <p id={id} className="escalation-guide-recommended">
      {picked
        ? <><strong>Recommended: {picked.label}.</strong> {guide.recommended.reason}</>
        : <><strong>No recommendation.</strong> {guide.recommended.reason}</>}
    </p>
  );
}

/**
 * What each offered option does, behind a native disclosure: keyboard-operable
 * with no script. With `why` it holds the rest of the guide too, for a screen
 * with room for the question and its answers alone.
 */
export function GuideEffects({ guide, options, label = 'What each choice does', why = false }: { guide: EscalationGuide; options: readonly EscalationOption[]; label?: string; why?: boolean }): React.ReactElement | null {
  const described = options.filter((o) => guide.effects[o.id]);
  if (described.length === 0 && !why) return null;
  return (
    <details className="escalation-guide-effects">
      <summary>{label}</summary>
      {why && <GuideWhy guide={guide} />}
      <dl>
        {described.map((o) => (
          <React.Fragment key={o.id}>
            <dt>{o.label}</dt>
            <dd>{guide.effects[o.id]}</dd>
          </React.Fragment>
        ))}
      </dl>
      {why && <GuideAfterwards guide={guide} />}
    </details>
  );
}

/** Whether the run carries on by itself once this is answered. */
export function GuideAfterwards({ guide }: { guide: EscalationGuide }): React.ReactElement {
  return <p className="escalation-guide-afterwards" data-by-itself={guide.afterwards.byItself}>{guide.afterwards.text}</p>;
}
