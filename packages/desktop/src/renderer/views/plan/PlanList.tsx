import { useContext, useEffect, useRef } from 'react';
import { LiftPlanFilterContext } from '@ordewell/ui';
import type { DaemonHost } from '../../session/DaemonHost';
import { settleReveal, useRevealRequest } from '../../session/selection';
import { ChatSurface } from '../../session/useSession';

/** How many frames a reveal waits for its card: a drawer opened for it mounts the list, and the plan arrives after. */
const REVEAL_FRAMES = 30;

/**
 * The plan as a list (W3): the chat's own cards, drawn without its
 * conversation, so every row action is the one the extension offers and
 * answers the same way. A task revealed from elsewhere (the graph, Needs you,
 * Changes) is scrolled to once its card has opened; a task's checkpoint
 * question, which is drawn above the cards, is scrolled to itself, or to the
 * question drawn ahead of it.
 */
export function PlanList({ host }: { host: DaemonHost }): JSX.Element {
  const root = useRef<HTMLDivElement>(null);
  const reveal = useRevealRequest(host);
  const lift = useContext(LiftPlanFilterContext);
  useEffect(() => {
    if (!reveal) return undefined;
    // Asked for by name from elsewhere: it is shown in its place, whatever the list was narrowed to.
    lift();
    let frame = 0;
    let tries = 0;
    let gone = false;
    const land = (card: HTMLElement): void => {
      if (gone) return;
      const scroller = card.closest('.frame-plan-body');
      card.scrollIntoView({ block: scroller && card.offsetHeight > scroller.clientHeight ? 'start' : 'nearest' });
      settleReveal(host, reveal.serial);
    };
    const seek = (): void => {
      // A checkpoint's question sits above the cards, not in its task's card: scroll to it once drawn.
      // The plan asks one checkpoint at a time, so with another task's question drawn first, that one
      // is the one to answer before this task's can be: its card has no Approve or Reject.
      const questions = reveal.checkpointOf === undefined ? []
        : [...root.current?.querySelectorAll<HTMLElement>('.checkpoint-panel[data-checkpoint-task]') ?? []];
      const question = questions.find((el) => el.dataset.checkpointTask === reveal.checkpointOf) ?? questions[0];
      if (question) { land(question); return; }
      const card = [...root.current?.querySelectorAll<HTMLElement>('[data-task-id]') ?? []]
        .find((el) => el.dataset.taskId === reveal.taskId);
      // An opening card grows: scrolling before its body is drawn would leave that body below the fold.
      const body = card?.querySelector<HTMLElement>('.task-card-body');
      if (card && (body || tries >= REVEAL_FRAMES) && (reveal.checkpointOf === undefined || tries >= REVEAL_FRAMES)) {
        // The body grows from no height (styles.css, .task-card-reveal): scroll once it has its own,
        // at once where it does not move (reduced motion, no animation support).
        const growing = body?.parentElement?.getAnimations?.().filter((a) => Number.isFinite(a.effect?.getComputedTiming().endTime)) ?? [];
        if (growing.length === 0) land(card);
        else void Promise.all(growing.map((a) => a.finished.catch(() => undefined))).then(() => land(card));
        return;
      }
      if (tries++ < REVEAL_FRAMES) frame = requestAnimationFrame(seek);
      else settleReveal(host, reveal.serial);
    };
    seek();
    return () => { gone = true; cancelAnimationFrame(frame); };
  }, [host, reveal, lift]);
  return (
    // Drawn as if absent, so the chat keeps its place in the panel's column.
    <div ref={root} className="plan-list-host" style={{ display: 'contents' }}>
      <ChatSurface host={host} layout="plan" />
    </div>
  );
}
