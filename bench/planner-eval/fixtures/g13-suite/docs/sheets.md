# packages/sheets

A spreadsheet engine without a screen.

## Cells

- `set('B2', '=A1*2')`, `get('B2')` for the value and `formula('B2')` for the text.
- A value is a number, a text, a boolean, a date or an error: `#REF!`, `#NAME?`,
  `#VALUE!`, `#DIV/0!`, `#N/A` or `#CYCLE!`. An error passes on to what reads it.

## Formulas

- Numbers, texts, `TRUE`, references with `$`, ranges, names, other sheets as
  `Costs!A1:B9` and `'My sheet'!A1`, the operators `+ - * / ^ & % = <> < <= > >=`
  with a spreadsheet's order, and calls.
- A formula with a fault keeps its text and says where the fault is.

## Functions

- `SUM`, `AVERAGE`, `MIN`, `MAX`, `COUNT`, `COUNTA`, `COUNTIF`, `SUMIF`, `IF`,
  `IFERROR`, `AND`, `OR`, `NOT`, `ROUND`, `VLOOKUP`, `INDEX`, `MATCH`, `LEFT`,
  `RIGHT`, `MID`, `LEN`, `TRIM`, `CONCAT`, `DATE`, `YEAR`, `MONTH`, `DAY`, `TODAY`.

## Recalculation

- A change recalculates only what depends on it, in an order that reads each
  cell once. A cycle marks its own cells and no others.

## Rows and columns

- `insertRows`, `deleteRows` and the same for columns move cells and rewrite
  every reference to them; one to a deleted cell becomes `#REF!`.
- `copy('A1:B2', 'D1')` shifts what has no `$`.

## Undo

- `undo()` and `redo()` for every change, 100 steps, a paste as one step.

## Files

- CSV in and out with quoting and a chosen separator, and a file format of its
  own that keeps formulas, names and formats. A damaged file opens as far as
  it can be read and says what was lost.

## Formats

- `0.00`, `#,##0`, `0%`, `yyyy-mm-dd` and text, shown by `display('B2')`.
