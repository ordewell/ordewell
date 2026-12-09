import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent, type MouseEvent } from 'react';
import { Copy } from 'lucide-react';
import { IconButton } from '@ordewell/ui/design';
import { writeClipboardText } from '../../../../clipboard';
import type { Merge, Table } from './table';

/**
 * The sheet viewer's read-only grid: only the rows and columns in view are in
 * the DOM, so a sheet of a hundred thousand rows draws as fast as one of ten.
 * The header row stays on top and the row numbers on the left as it scrolls.
 * One cell is selected at a time; its full text is in the bar below the grid,
 * and Mod+C or the bar's button copies it.
 */

export const ROW_HEIGHT = 24;
const HEADER_HEIGHT = 26;
/** Rows and columns drawn past each edge, so a quick scroll shows no gap. */
const OVERSCAN_ROWS = 8;
const OVERSCAN_COLUMNS = 2;
/** Rows a column's width is judged from. */
const WIDTH_SAMPLE = 400;
const CHAR_WIDTH = 7.5;
const CELL_PADDING = 16;
const MIN_WIDTH = 56;
const MAX_WIDTH = 280;
const MAX_MERGE_CELLS = 10_000;

/** A, B, …, Z, AA, AB: a spreadsheet's name for a zero-based column. */
export function columnName(column: number): string {
  let name = '';
  for (let n = column + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
}

const widthOf = (text: string): number => {
  const newline = text.indexOf('\n');
  const length = newline === -1 ? text.length : newline;
  return Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.ceil(length * CHAR_WIDTH) + CELL_PADDING));
};

export interface GridProps {
  table: Table;
  /** `first-row`: a delimited text's first record names the columns. `letters`: a workbook's A, B, C over every row. */
  header: 'first-row' | 'letters';
  /** What the grid is, for a screen reader: the file or the sheet. */
  label: string;
}

interface Cell { row: number; column: number }

/** The first index whose offset ends past `at`: offsets are each column's left edge, plus the total at the end. */
function columnAt(offsets: number[], at: number): number {
  let low = 0;
  let high = offsets.length - 2;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (offsets[mid] <= at) low = mid;
    else high = mid - 1;
  }
  return Math.max(0, low);
}

export function Grid({ table, header, label }: GridProps): JSX.Element {
  const id = useId();
  const scroller = useRef<HTMLDivElement>(null);
  const first = header === 'first-row' ? 1 : 0;
  const bodyRows = Math.max(0, table.rows.length - first);
  const columns = Math.max(1, table.columns);
  const headers = header === 'first-row' ? table.rows[0] ?? [] : undefined;
  const cellText = useCallback((row: number, column: number): string => table.rows[row + first]?.[column] ?? '', [table, first]);

  const widths = useMemo(() => {
    const result = Array.from({ length: columns }, (_, column) => widthOf(headers ? headers[column] ?? '' : columnName(column)));
    const end = Math.min(table.rows.length, first + WIDTH_SAMPLE);
    for (let row = first; row < end; row++) {
      const cells = table.rows[row] ?? [];
      for (let column = 0; column < cells.length; column++) result[column] = Math.max(result[column] ?? MIN_WIDTH, widthOf(cells[column] ?? ''));
    }
    return result;
  }, [table, columns, first, headers]);
  const offsets = useMemo(() => {
    const result = [0];
    for (const width of widths) result.push((result.at(-1) ?? 0) + width);
    return result;
  }, [widths]);
  const numberWidth = Math.max(40, String(bodyRows).length * 8 + 16);
  const totalWidth = numberWidth + (offsets.at(-1) ?? 0);
  const totalHeight = HEADER_HEIGHT + bodyRows * ROW_HEIGHT;

  // Merges by the row they start on, and the cells they cover, past the first.
  const merges = useMemo(() => {
    const byRow = new Map<number, Merge[]>();
    const covered = new Map<string, Merge>();
    for (const merge of table.merges ?? []) {
      // A merge over a whole column or more would cost more to index than it shows.
      if ((merge.bottom - merge.top + 1) * (merge.right - merge.left + 1) > MAX_MERGE_CELLS) continue;
      const top = merge.top - first;
      const shifted = { ...merge, top, bottom: merge.bottom - first };
      if (shifted.bottom < 0) continue;
      for (let row = Math.max(0, top); row <= shifted.bottom; row++) {
        byRow.set(row, [...byRow.get(row) ?? [], shifted]);
        for (let column = merge.left; column <= merge.right; column++) if (row !== top || column !== merge.left) covered.set(`${row}:${column}`, shifted);
      }
    }
    return { byRow, covered };
  }, [table, first]);

  const [view, setView] = useState({ top: 0, left: 0, width: 0, height: 0 });
  const measure = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    setView({ top: el.scrollTop, left: el.scrollLeft, width: el.clientWidth, height: el.clientHeight });
  }, []);
  useLayoutEffect(() => {
    measure();
    const el = scroller.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [measure]);

  const [active, setActive] = useState<Cell>();
  // A new table (another sheet, the file changed) starts at the top, with nothing selected.
  useEffect(() => {
    setActive(undefined);
    if (scroller.current) { scroller.current.scrollTop = 0; scroller.current.scrollLeft = 0; }
    measure();
  }, [table, measure]);

  const firstRow = Math.max(0, Math.floor(view.top / ROW_HEIGHT) - OVERSCAN_ROWS);
  const lastRow = Math.min(bodyRows - 1, Math.ceil((view.top + Math.max(0, view.height - HEADER_HEIGHT)) / ROW_HEIGHT) + OVERSCAN_ROWS);
  const firstColumn = Math.max(0, columnAt(offsets, view.left) - OVERSCAN_COLUMNS);
  const lastColumn = Math.min(columns - 1, columnAt(offsets, view.left + Math.max(0, view.width - numberWidth)) + OVERSCAN_COLUMNS);

  const cellId = (cell: Cell): string => `${id}-${cell.row}-${cell.column}`;
  const anchorOf = (cell: Cell): Cell => {
    const merge = merges.covered.get(`${cell.row}:${cell.column}`);
    return merge ? { row: Math.max(0, merge.top), column: merge.left } : cell;
  };

  const reveal = (cell: Cell): void => {
    const el = scroller.current;
    if (!el) return;
    const rowsHeight = el.clientHeight - HEADER_HEIGHT;
    const top = cell.row * ROW_HEIGHT;
    if (top < el.scrollTop) el.scrollTop = top;
    else if (top + ROW_HEIGHT > el.scrollTop + rowsHeight) el.scrollTop = top + ROW_HEIGHT - rowsHeight;
    const left = offsets[cell.column] ?? 0;
    const right = left + (widths[cell.column] ?? 0);
    const columnsWidth = el.clientWidth - numberWidth;
    if (left < el.scrollLeft) el.scrollLeft = left;
    else if (right > el.scrollLeft + columnsWidth) el.scrollLeft = right - columnsWidth;
    measure();
  };

  const select = (cell: Cell): void => {
    setActive(cell);
    reveal(cell);
  };

  const activeText = active ? cellText(active.row, active.column) : '';
  const copy = (): void => {
    if (!active) return;
    void writeClipboardText(activeText).catch(() => undefined);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (bodyRows === 0) return;
    const mod = event.metaKey || event.ctrlKey;
    if (mod && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'c') {
      if (!active) return;
      event.preventDefault();
      copy();
      return;
    }
    const at = active ?? { row: 0, column: 0 };
    const page = Math.max(1, Math.floor((view.height - HEADER_HEIGHT) / ROW_HEIGHT) - 1);
    const clampRow = (row: number): number => Math.min(bodyRows - 1, Math.max(0, row));
    const clampColumn = (column: number): number => Math.min(columns - 1, Math.max(0, column));
    let next: Cell | undefined;
    switch (event.key) {
      case 'ArrowDown': next = active ? { ...at, row: clampRow(at.row + 1) } : at; break;
      case 'ArrowUp': next = { ...at, row: clampRow(at.row - 1) }; break;
      case 'ArrowRight': next = active ? { ...at, column: clampColumn(at.column + 1) } : at; break;
      case 'ArrowLeft': next = { ...at, column: clampColumn(at.column - 1) }; break;
      case 'PageDown': next = { ...at, row: clampRow(at.row + page) }; break;
      case 'PageUp': next = { ...at, row: clampRow(at.row - page) }; break;
      case 'Home': next = mod ? { row: 0, column: 0 } : { ...at, column: 0 }; break;
      case 'End': next = mod ? { row: bodyRows - 1, column: columns - 1 } : { ...at, column: columns - 1 }; break;
      default: return;
    }
    event.preventDefault();
    select(next);
  };

  // The Edit menu's Copy, and Mod+C where the menu takes it first.
  const onCopy = (event: ClipboardEvent<HTMLDivElement>): void => {
    if (!active) return;
    event.preventDefault();
    event.clipboardData.setData('text/plain', activeText);
  };

  const onMouseDown = (event: MouseEvent<HTMLDivElement>): void => {
    const target = (event.target as HTMLElement).closest<HTMLElement>('[data-cell]');
    if (!target) return;
    const [row, column] = (target.dataset.cell ?? '').split(':').map(Number);
    if (row === undefined || column === undefined || Number.isNaN(row) || Number.isNaN(column)) return;
    setActive(anchorOf({ row, column }));
  };

  const rowElements: JSX.Element[] = [];
  for (let row = firstRow; row <= lastRow; row++) {
    const cells: JSX.Element[] = [];
    // A merge that starts left of the columns in view is still drawn, so its text shows.
    const anchors = new Set<number>();
    for (const merge of merges.byRow.get(row) ?? []) if (merge.top === row && merge.left < firstColumn && merge.right >= firstColumn) anchors.add(merge.left);
    for (let column = firstColumn; column <= lastColumn; column++) anchors.add(column);
    for (const column of anchors) {
      const cover = merges.covered.get(`${row}:${column}`);
      if (cover && cover.top === row) continue;
      const merge = merges.byRow.get(row)?.find((m) => m.top === row && m.left === column);
      const width = merge ? (offsets[merge.right + 1] ?? 0) - (offsets[column] ?? 0) : widths[column] ?? MIN_WIDTH;
      const text = cover ? '' : cellText(row, column);
      const selected = active?.row === row && active.column === column;
      const cut = text.includes('\n') || widthOf(text) > width || widthOf(text) >= MAX_WIDTH;
      cells.push(
        <div
          key={column}
          id={cellId({ row, column })}
          role="gridcell"
          aria-colindex={column + 2}
          aria-selected={selected}
          data-cell={`${row}:${column}`}
          className={['sg-cell', selected && 'sg-active', merge && 'sg-merge', cover && 'sg-covered'].filter(Boolean).join(' ')}
          style={{ left: numberWidth + (offsets[column] ?? 0), width }}
          title={cut ? text : undefined}
        >
          {text}
        </div>,
      );
    }
    rowElements.push(
      <div key={row} role="row" aria-rowindex={row + 2} className="sg-row" style={{ top: HEADER_HEIGHT + row * ROW_HEIGHT, width: totalWidth }}>
        <div role="rowheader" className="sg-number" style={{ width: numberWidth }}>{row + 1}</div>
        {cells}
      </div>,
    );
  }

  const headerCells: JSX.Element[] = [];
  for (let column = firstColumn; column <= lastColumn; column++) {
    const text = headers ? headers[column] ?? '' : columnName(column);
    const width = widths[column] ?? MIN_WIDTH;
    headerCells.push(
      <div
        key={column}
        role="columnheader"
        aria-colindex={column + 2}
        className="sg-head"
        style={{ left: numberWidth + (offsets[column] ?? 0), width }}
        title={widthOf(text) > width ? text : undefined}
      >
        {text}
      </div>,
    );
  }

  const activeRendered = active && active.row >= firstRow && active.row <= lastRow;
  // A workbook's cell by its name, B3; a delimited text's by its row and its column's header.
  const where = active && (headers ? `Row ${active.row + 1}, ${headers[active.column] || columnName(active.column)}` : `${columnName(active.column)}${active.row + 1}`);
  return (
    <div className="sg">
      <div
        ref={scroller}
        className="sg-scroll"
        role="grid"
        aria-label={label}
        aria-readonly="true"
        aria-rowcount={bodyRows + 1}
        aria-colcount={columns + 1}
        aria-activedescendant={active && activeRendered ? cellId(active) : undefined}
        tabIndex={0}
        onScroll={measure}
        onKeyDown={onKeyDown}
        onCopy={onCopy}
        onMouseDown={onMouseDown}
      >
        <div className="sg-canvas" style={{ width: totalWidth, height: totalHeight }}>
          <div role="row" aria-rowindex={1} className="sg-header" style={{ width: totalWidth }}>
            <div role="columnheader" className="sg-corner" style={{ width: numberWidth }} aria-label="Row" />
            {headerCells}
          </div>
          {rowElements}
        </div>
      </div>
      <div className="sg-status">
        {active ? (
          <>
            <span className="sg-where">{where}</span>
            <span className="sg-value" title={activeText}>{activeText || 'Empty cell'}</span>
            <IconButton icon={Copy} label="Copy cell" title="Copy cell" onClick={copy} />
          </>
        ) : (
          <span className="sg-summary">
            {bodyRows.toLocaleString()} {bodyRows === 1 ? 'row' : 'rows'}, {columns.toLocaleString()} {columns === 1 ? 'column' : 'columns'}
          </span>
        )}
      </div>
    </div>
  );
}
