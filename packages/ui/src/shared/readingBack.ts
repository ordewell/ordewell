/**
 * What is above the oldest line of a log that is read from its end: more, not
 * asked for, on its way, or a page that did not come; `start`, once it was
 * read back to its first line; `elsewhere`, for a computer that has more and
 * cannot send it.
 */
export type ReadingBack = 'more' | 'loading' | 'failed' | 'start' | 'elsewhere';
