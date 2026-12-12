/**
 * One client's plan edits, sent one at a time. An edit made before the one
 * ahead of it was answered was made on a plan this client had itself just
 * changed, so it names the plan that edit left, and only another client's
 * change refuses it (ADR-0084 M8). Browser-safe: every surface edits plans.
 */
export function planEditChain() {
  let tail: Promise<unknown> = Promise.resolve();
  /** The plans this client's own edits moved on from, up to `latest`. */
  let passed = new Set<string>();
  let latest: string | undefined;

  return <T extends { revision?: string }>(seen: string | undefined, send: (revision: string | undefined) => Promise<T>): Promise<T> => {
    const sent = tail.then(async () => {
      const base = seen !== undefined && passed.has(seen) ? latest : seen;
      const answer = await send(base);
      if (base !== undefined && answer.revision !== undefined) {
        if (base !== latest) passed = new Set();
        passed.add(base);
        latest = answer.revision;
      }
      return answer;
    });
    tail = sent.catch(() => {});
    return sent;
  };
}
