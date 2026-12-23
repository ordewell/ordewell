/**
 * A planner's message without the plan it writes as a fenced JSON object,
 * finished or still being written. The plan itself is drawn as one once it is
 * read, and until then the lines would be all a small screen shows.
 */
export function withoutPlanJson(text: string): string {
  return text.replace(/```(?:json)?[ \t]*\n\s*\{([\s\S]*?)(?:\n```|$)/g, (fence, inside: string) => {
    const open = !fence.endsWith('```');
    // Until its first key is there, an open object is taken for the plan it nearly always is.
    return /^\s*"tasks"\s*:/.test(inside) || (open && /^\s*("(t(a(s(k(s"?)?)?)?)?)?)?$/.test(inside)) ? '' : fence;
  });
}
