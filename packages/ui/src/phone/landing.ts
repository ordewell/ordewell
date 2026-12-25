const ROOM = '--phone-land-room';

const scrollerOf = (within: Element | null | undefined): HTMLElement | null => within?.closest<HTMLElement>('.phone-scroll') ?? null;

/**
 * Brings the card a person was sent to to the top. The list ends before its
 * last cards can get there, which would leave another task's buttons first
 * under the thumb, so it is given the room it lacks.
 */
export function landOn(card: HTMLElement | undefined): void {
  if (!card) return;
  const scroller = scrollerOf(card);
  scroller?.style.removeProperty(ROOM);
  card.scrollIntoView({ block: 'start' });
  const short = scroller ? Math.ceil(card.getBoundingClientRect().top - scroller.getBoundingClientRect().top) : 0;
  if (!scroller || short <= 0) return;
  scroller.style.setProperty(ROOM, `${short}px`);
  card.scrollIntoView({ block: 'start' });
}

/** The card has gone, and with it what the room was for. */
export function leaveLanding(within: Element | null): void {
  scrollerOf(within)?.style.removeProperty(ROOM);
}
