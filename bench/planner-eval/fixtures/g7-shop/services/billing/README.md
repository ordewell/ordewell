# billing

Invoices, their taxes and their HTTP API. `src/server.mjs` turns a request
`{ method, path, query, body }` into `{ status, body }`; the rest is called by it.
Owned by the billing team.

- `src/store.mjs`: invoices in memory
- `src/tax.mjs`: the tax of a line, by its class
- `src/invoices.mjs`: creating, reading and voiding an invoice
