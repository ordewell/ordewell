/** The orders' count and total in cents, by customer, highest total first. */
export function totals(orders) {
  const byCustomer = new Map();
  for (const { customer, amount } of orders) {
    const row = byCustomer.get(customer) ?? { customer, orders: 0, amount: 0 };
    row.orders++;
    row.amount += amount;
    byCustomer.set(customer, row);
  }
  return [...byCustomer.values()].sort((a, b) => b.amount - a.amount);
}

/** The report as aligned text, one customer to a line. */
export function renderText(rows) {
  return rows.map((r) => `${r.customer.padEnd(12)} ${String(r.orders).padStart(3)} ${(r.amount / 100).toFixed(2).padStart(10)}`).join('\n');
}
