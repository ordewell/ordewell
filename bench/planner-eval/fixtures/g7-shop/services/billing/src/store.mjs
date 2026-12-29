/** Invoices in memory, by id, in the order they were added. */
export function createStore() {
  const byId = new Map();
  let last = 0;
  return {
    add(invoice) {
      const saved = { ...invoice, id: `inv-${++last}` };
      byId.set(saved.id, saved);
      return saved;
    },
    get: (id) => byId.get(id) ?? null,
    update(id, changes) {
      const next = { ...byId.get(id), ...changes };
      byId.set(id, next);
      return next;
    },
    all: () => [...byId.values()],
  };
}
