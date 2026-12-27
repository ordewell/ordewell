import { uiText } from '@ordewell/core/plan-utils';
import { useId, useState } from 'react';
import { ChevronUp } from 'lucide-react';
import {
  accountLimitPercentText, accountLimitsTitle, accountLimitWindowLabel, hasAccountLimits, resumeTime,
  type AccountLimitSnapshot, type ContextFill,
} from '@ordewell/core/plan-utils';

/** One measure in full: what the line says elsewhere, and what its hover adds there. */
export interface UsageDetail {
  heading: string;
  text?: string | null;
  more?: string;
}

/** The context as a share of what it is measured against, as core's meter reads it. */
function contextShort(fill: ContextFill | undefined): string | null {
  const against = fill && (fill.compaction?.startsAtTokens ?? fill.windowTokens);
  return against ? `Context ${accountLimitPercentText(fill.usedTokens / against * 100).replace(' used', '')}` : null;
}

/** The window closest to full, of every account and allowance: the one that stops work first. */
function fullestLimit(limits: readonly AccountLimitSnapshot[]): string | null {
  let fullest: { percent: number; text: string } | null = null;
  for (const { buckets, status } of limits) {
    for (const window of buckets.flatMap((bucket) => bucket.windows)) {
      if (window.usedPercent === null || (fullest && window.usedPercent <= fullest.percent)) continue;
      const percent = accountLimitPercentText(window.usedPercent).replace(' used', '');
      fullest = { percent: window.usedPercent, text: `${accountLimitWindowLabel(window)} limit ${percent}${status === 'stale' ? ' (stale)' : ''}` };
    }
  }
  return fullest?.text ?? null;
}

/**
 * The usage line where there is no pointer to hover with: what is about to
 * run out, in few enough words to be read whole, and a tap for the rest.
 */
export default function TouchUsage({ context, limits, cost, details }: {
  context?: ContextFill;
  limits: readonly AccountLimitSnapshot[];
  /** Stands in when neither a context nor a limit is known. */
  cost?: string | null;
  details: readonly UsageDetail[];
}): JSX.Element | null {
  const [open, setOpen] = useState(false);
  const id = useId();
  const now = new Date();
  const known = limits.filter(hasAccountLimits);
  // In the line's own order, so what it was tapped for is at the top.
  const [first, ...rest] = details;
  const all: UsageDetail[] = [
    ...(first ? [first] : []),
    ...known.map((snapshot): UsageDetail => ({ heading: uiText('{label} limits', { label: snapshot.label }), more: accountLimitsTitle(snapshot, (at) => resumeTime(at, now)) })),
    ...rest,
  ].filter((detail) => detail.text || detail.more);
  if (all.length === 0) return null;
  const short = [contextShort(context), fullestLimit(known)].filter((part) => part !== null).join(' · ') || cost || 'Usage';
  return (
    <div className="touch-usage">
      {open && (
        <section id={id} className="touch-usage-details" aria-label={uiText("Usage")}>
          {all.map(({ heading, text, more }) => (
            <div key={heading}>
              <h4>{heading}</h4>
              {text && <p>{text}</p>}
              {more?.split('\n').map((line, index) => <p key={index}>{line}</p>)}
            </div>
          ))}
        </section>
      )}
      <button type="button" className="touch-usage-line" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(!open)}>
        <span>{short}</span><ChevronUp size={12} aria-hidden="true" />
      </button>
    </div>
  );
}
