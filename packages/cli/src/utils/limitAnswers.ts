/** How the person answers at their own token limit for a subplanner (ADR-0056 M5): nobody else can, at any level. */
export const limitAnswers = (ref: string, scope = ''): string =>
  `\`ordewell checkpoint ${ref} approve${scope}\` continues it with the same amount again, and \`ordewell checkpoint ${ref} reject${scope}\` stops it there.`;
