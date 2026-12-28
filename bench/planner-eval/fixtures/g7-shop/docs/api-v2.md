# The API's second version

Both services answer under `/v2` from the next release on. `/v1` keeps
answering exactly as it does today, for the callers that have not moved.

## Common to every `/v2` answer

- A success is `{ "data": ... }`, a failure `{ "error": { "code", "message" } }`.
- Unknown paths are 404 `not_found`, a wrong method is 405 `wrong_method`, and
  bad input is 400 `bad_input`.
- A list takes `limit` (1 to 100, 20 when left out) and `cursor`, and answers
  `next`, a cursor or null, beside `data`.

## Billing

- `GET /v2/invoices` lists invoices, newest first, filtered by `customer` and `status`.
- `GET /v2/invoices/:id` answers one, its lines with their tax each.
- `POST /v2/invoices` takes `{ customer, lines: [{ sku, quantity, unitAmount, taxClass }] }`.
  An `idempotencyKey` sent twice answers the first invoice again.
- `POST /v2/invoices/:id/void` voids an open one; a paid one is 409 `not_voidable`.

## Search

- `GET /v2/products?q=` answers products by rank, best first, with the matched
  words of each under `matches`.
- A word matches its prefix, and one wrong letter in a word of five or more.
- `"quoted words"` match as a phrase, and `-word` leaves a product out.
- `POST /v2/products` adds or replaces a product; `DELETE /v2/products/:sku`
  removes it, and it is gone from the next answer.
