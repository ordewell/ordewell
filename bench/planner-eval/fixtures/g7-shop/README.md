# shop-kit

The back office of a small shop. Plain Node, no dependencies.

| Path | What it is | Checked by |
| --- | --- | --- |
| `src/duration.mjs` | reads a duration such as `1h 30m` as seconds | `npm test`, `npm run conformance` |
| `src/report.mjs`, `bin/report.mjs` | totals the orders of a JSON file and prints them | `npm test` |
| `services/billing/` | invoices, their taxes and their HTTP API | `npm test`, `npm run contract:billing` |
| `services/search/` | the product index, its queries and their HTTP API | `npm test`, `npm run contract:search` |
| `contract/` | what each service promises its callers | |
| `docs/` | the API's second version, the rate limiter's contract | |

The two services share no code and import nothing from each other. Each has
its own README. `npm test` passes. `npm run conformance` and the two
contract checks do not yet.
