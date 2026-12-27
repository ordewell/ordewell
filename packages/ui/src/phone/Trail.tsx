import { uiText } from '@ordewell/core/plan-utils';
import { ChevronRight } from 'lucide-react';

export interface Crumb { id: string; title: string; go: () => void }

/** The way down to the screen in front, whose own name is in the app's bar: each level a tap away, the main planner always. */
export function Trail({ onMain, above }: { onMain: () => void; above: readonly Crumb[] }): JSX.Element {
  return (
    <nav className="phone-trail" aria-label={uiText("Where you are")}>
      <button type="button" onClick={onMain}><span>{uiText("Main planner")}</span></button>
      {above.map(({ id, title, go }) => (
        <span key={id} className="phone-trail-step">
          <ChevronRight size={12} aria-hidden="true" />
          <button type="button" onClick={go}><span>{title}</span></button>
        </span>
      ))}
    </nav>
  );
}
