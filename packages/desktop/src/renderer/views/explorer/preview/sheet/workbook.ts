import { read, utils, type CellObject, type WorkSheet } from 'xlsx';
import { MAX_ROWS, type Merge, type Table } from './table';

/**
 * A workbook's sheets as the grid draws them, read by SheetJS (ADR-0064,
 * Previews). Runs in the sheet viewer's worker (workbook.worker.ts), and inline
 * where there is no worker, as in a unit test.
 */

export interface SheetTable extends Table {
  name: string;
}

/** A refusal worded for the user, shown in the preview's error state. */
export class WorkbookError extends Error {}

const ZIP = [0x50, 0x4b];
const OLE = [0xd0, 0xcf, 0x11, 0xe0];
const startsWith = (data: Uint8Array, magic: number[]): boolean => magic.every((byte, at) => data[at] === byte);
const DAMAGED = 'This file is not a readable workbook. It may be damaged.';

/**
 * Whether a zip ends in its end-of-central-directory record, within the
 * 64 KiB a trailing comment may take. SheetJS never returns from some
 * truncated zips, so one cut short is refused before it is handed over.
 */
function zipIsWhole(data: Uint8Array): boolean {
  const earliest = Math.max(0, data.length - 22 - 0xffff);
  for (let at = data.length - 22; at >= earliest; at--) {
    if (data[at] === 0x50 && data[at + 1] === 0x4b && data[at + 2] === 0x05 && data[at + 3] === 0x06) return true;
  }
  return false;
}

/** The text a cell shows: SheetJS's formatted text, a formula's cached value with it. */
function display(cell: CellObject | undefined): string {
  if (!cell) return '';
  if (cell.w !== undefined) return cell.w;
  if (cell.v === undefined || cell.v === null) return '';
  if (cell.t === 'b') return cell.v ? 'TRUE' : 'FALSE';
  if (cell.v instanceof Date) return cell.v.toISOString();
  return String(cell.v);
}

function tableOf(name: string, sheet: WorkSheet): SheetTable {
  const ref = sheet['!ref'];
  const data: Array<Array<CellObject | undefined> | undefined> = sheet['!data'] ?? [];
  if (!ref) return { name, rows: [], columns: 0, truncated: false };
  const range = utils.decode_range(ref);
  // One row past the cap is read only to know the sheet goes on.
  const truncated = range.e.r >= MAX_ROWS;
  const last = Math.min(range.e.r, MAX_ROWS - 1);
  const columns = range.e.c + 1;
  const rows: string[][] = [];
  for (let r = 0; r <= last; r++) {
    const cells = data[r];
    const row: string[] = [];
    if (cells) {
      let end = Math.min(cells.length, columns);
      while (end > 0 && display(cells[end - 1]) === '') end--;
      for (let c = 0; c < end; c++) row.push(display(cells[c]));
    }
    rows.push(row);
  }
  const merges: Merge[] = (sheet['!merges'] ?? [])
    .filter((merge) => merge.s.r <= last)
    .map((merge) => ({ top: merge.s.r, left: merge.s.c, bottom: Math.min(merge.e.r, last), right: merge.e.c }));
  return { name, rows, columns, truncated, merges };
}

/** Every sheet a reader of the workbook sees, in order: hidden sheets are left out. */
export function readWorkbook(data: Uint8Array, extension: string): SheetTable[] {
  if (data.length === 0) return [];
  // An xlsx or ods is a zip; an encrypted one is an OLE file, which SheetJS names as such.
  if ((extension === 'xlsx' || extension === 'ods') && !startsWith(data, ZIP) && !startsWith(data, OLE)) throw new WorkbookError(DAMAGED);
  if (startsWith(data, ZIP) && !zipIsWhole(data)) throw new WorkbookError(DAMAGED);
  let book;
  try {
    book = read(data, { type: 'array', dense: true, sheetRows: MAX_ROWS + 1, cellFormula: false, cellHTML: false, cellStyles: false, bookVBA: false });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/password|encrypt/i.test(message)) throw new WorkbookError('This workbook is protected by a password, so it cannot be previewed.');
    throw new WorkbookError(DAMAGED);
  }
  const hidden = new Set((book.Workbook?.Sheets ?? []).filter((sheet) => sheet.Hidden).map((sheet) => sheet.name));
  const names = book.SheetNames.filter((name) => !hidden.has(name));
  return (names.length > 0 ? names : book.SheetNames).map((name) => tableOf(name, book.Sheets[name]));
}
