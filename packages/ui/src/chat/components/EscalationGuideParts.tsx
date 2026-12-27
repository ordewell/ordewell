import { uiText } from '@ordewell/core/plan-utils';
import React from 'react';
import type { Escalation, EscalationOption, EscalationOptionId } from '@ordewell/core';

/** The guide as an escalation carries it; core keeps the shape, and this package follows it. */
export type EscalationGuide = NonNullable<Escalation['guide']>;

/** Whether the guide advises this option: its button is the filled one, and is described by {@link Advice}. */
export function isRecommended(guide: EscalationGuide | undefined, option: EscalationOptionId): boolean {
  return guide?.recommended.option === option;
}

/**
 * What the advised button is described by, so a screen reader hears that it is
 * advised, why, and what it does. Never drawn, and beside the buttons rather
 * than under Details: a browser reads nothing out of a closed disclosure.
 */
export function Advice({ guide, id }: { guide: EscalationGuide | undefined; id: string }): React.ReactElement | null {
  const option = guide?.recommended.option;
  if (!guide || !option) return null;
  return <span id={id} hidden>{uiText("Advised:")} {guide.recommended.reason} {guide.effects[option]}</span>;
}

/** What a failure says in place of its buttons while the planner is on it. */
export const WITH_PLANNER = uiText('The planner is on it.');

interface GuideDetailsProps {
  /** Absent from an older daemon, whose items have nothing more to say. */
  guide: EscalationGuide | undefined;
  options: readonly EscalationOption[];
  /** The whole reason, where the line at rest is not it: error output, and where the rest of it is. */
  more?: string;
  /** The answers themselves, for a wait that asks for none now. */
  children?: React.ReactNode;
}

/**
 * All that a person need not read to act (#505), behind one native disclosure:
 * keyboard-operable with no script.
 */
export function GuideDetails({ guide, options, more, children }: GuideDetailsProps): React.ReactElement | null {
  const described = options.filter((o) => guide?.effects[o.id]);
  if (!guide) return null;
  return (
    <details className="escalation-guide-effects">
      <summary>{uiText("Details")}</summary>
      {more && <p className="escalation-guide-more" dir="auto">{more}</p>}
      {described.length > 0 && (
        <dl>
          {described.map((o) => (
            <React.Fragment key={o.id}>
              <dt>{o.label}</dt>
              <dd>
                {guide.effects[o.id]}
                {isRecommended(guide, o.id) && <> {uiText("Advised:")} {guide.recommended.reason}</>}
              </dd>
            </React.Fragment>
          ))}
        </dl>
      )}
      <p className="escalation-guide-afterwards" data-by-itself={guide.afterwards.byItself}>{guide.afterwards.text}</p>
      {children}
    </details>
  );
}
