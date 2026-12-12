/** What the sheet viewer's grid draws (Grid.tsx), from a workbook's sheet or a delimited text. */

/** The rows a sheet shows; past them, a notice says the rest are not shown. */
export const MAX_ROWS = 100_000;

/** A merged range, by zero-based row and column, both ends included. */
export interface Merge {
  top: number;
  left: number;
  bottom: number;
  right: number;
}

export interface Table {
  /** Each cell as the file displays it: a number or a date formatted, a formula's cached value. */
  rows: string[][];
  /** The widest row's count of cells. */
  columns: number;
  /** Rows past the cap were left out. */
  truncated: boolean;
  merges?: Merge[];
}
