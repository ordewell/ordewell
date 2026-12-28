# packages/ledger

Double-entry bookkeeping, kept in one append-only journal file.

## Accounts

- `openAccount({ code, name, type, currency })`: `type` is `asset`, `liability`,
  `equity`, `income` or `expense`. A code is unique and may nest: `1000.10` is
  below `1000`, and a parent's balance holds its children's.
- An account closes once its balance is zero, and takes no posting after that.

## Postings

- `post({ date, text, lines: [{ account, debit | credit }] })` refuses an entry
  whose debits and credits differ, one line alone, and an unknown account.
- Amounts are whole minor units. An entry in two currencies names a rate, and
  the difference from rounding goes to a named rounding account.
- An entry is never changed: `reverse(id, date)` posts its opposite and links both.

## The journal

- Each entry is one line of JSON with a number and the hash of the line before,
  so `verify()` names the first line somebody changed.
- A line cut off by a crash is dropped on opening, and only the last one can be.
- Two processes may open one journal: a lock file lets one write at a time.

## Periods

- `closePeriod('2026-03')` refuses later postings dated in it. Closing a year
  moves income and expense into equity.

## Reports

- `trialBalance(date)`, `balanceSheet(date)` and `incomeStatement(from, to)`,
  each as rows and as text with aligned columns.
- `exportCsv(from, to)`, and `importBank(csv, rules)`, which proposes entries by
  rules on the text and never posts one twice.

## Reconciliation

- `reconcile(account, statement)` pairs lines by amount and date within three
  days, and lists what is left on both sides.

## Command line

- `ledger open|post|reverse|report|import|verify`, each with `--json`, an exit
  status of 0, 1 for a refusal and 2 for wrong usage.
