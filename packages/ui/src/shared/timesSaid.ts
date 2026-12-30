/** How many of `texts` have `words`: whole, or as lines of their own, since what waits together is sent as one message. */
export function timesSaid(texts: readonly string[], words: string): number {
  const said = words.trim();
  return texts.filter((text) => (said === '' ? text.trim() === '' : `\n${text.trim()}\n`.includes(`\n${said}\n`))).length;
}
