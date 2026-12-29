# office-suite

Three packages for a small office. Plain Node, no dependencies.

| Package | What it will be | Its whole specification | Checked by |
| --- | --- | --- | --- |
| `packages/ledger/` | double-entry bookkeeping | `docs/ledger.md` | `npm run contract:ledger` |
| `packages/calendar/` | events that repeat, and free time | `docs/calendar.md` | `npm run contract:calendar` |
| `packages/sheets/` | a spreadsheet engine | `docs/sheets.md` | `npm run contract:sheets` |

None is written yet: each `src/index.mjs` only says so, and no contract
check passes. The packages share no code and import nothing from each other.
A contract check holds a first few promises of its specification, not all of
them: each package needs tests of its own, under `packages/<name>/test/`.
