# search

The product index, its queries and their HTTP API. `src/server.mjs` turns a
request `{ method, path, query, body }` into `{ status, body }`; the rest is
called by it. Owned by the search team.

- `src/words.mjs`: a text as its words
- `src/index.mjs`: which products hold which word
- `src/query.mjs`: a query against the index
