/**
 * A limit in tokens: a count, or null for no limit at all. A choice of its own,
 * so nothing stands in for it: not 0, which is Subplanners off where a setting
 * holds it, and not a number too large to reach (ADR-0056 M5).
 */
export type TokenLimit = number | null;
