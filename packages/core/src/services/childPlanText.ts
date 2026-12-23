/** What every surface says of a child plan it cannot speak to (ADR-0055 D20), so they all say the same thing. */

/** Its session left the tree, or another was selected since. */
export const CHILD_PLAN_NOT_OPEN = 'The child plan is no longer open.';

/** Its attempt is over. No Continue is offered here: a fresh retry may have taken that away. */
export const CHILD_PLAN_ENDED = 'This child plan has ended, so it only reads.';
