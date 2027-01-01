import type { Table } from './table';
import { MAX_ROWS } from './table';

/**
 * CSV and TSV for the sheet viewer, parsed here rather than by SheetJS so a
 * large file never holds the window: the parser hands the event loop back
 * between slices of the text. RFC 4180 quoting, read leniently: a quote inside
 * an unquoted field is kept as it is, and an unclosed quote runs to the end.
 */

export type Delimiter = ',' | ';' | '\t';

/** How much text is parsed between two yields to the event loop. */
const SLICE = 256 * 1024;
/** How many records the delimiter is guessed from. */
const SAMPLE_RECORDS = 10;

/**
 * Bytes no delimited text holds: a NUL, outside UTF-16 with its byte order
 * mark. A zip, an xlsx or an old xls named .csv has them in its first header.
 */
export function isBinaryDelimited(data: Uint8Array): boolean {
  const utf16 = (data[0] === 0xff && data[1] === 0xfe) || (data[0] === 0xfe && data[1] === 0xff);
  return !utf16 && data.includes(0);
}

/**
 * A delimited file's bytes as text, its byte order mark dropped, or undefined
 * for binary: UTF-16 by its BOM, UTF-8 where the bytes hold more valid UTF-8
 * characters beyond ASCII than invalid bytes (a stray invalid byte shown as
 * U+FFFD, as an editor does), and Windows-1252 otherwise, the code page Excel
 * on Windows saves a "CSV (Comma delimited)" in.
 */
export function decodeDelimited(data: Uint8Array): string | undefined {
  if (isBinaryDelimited(data)) return undefined;
  if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder('utf-16le').decode(data);
  if (data[0] === 0xfe && data[1] === 0xff) return new TextDecoder('utf-16be').decode(data);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    const utf8 = new TextDecoder('utf-8').decode(data);
    // Windows-1252 text holds a valid UTF-8 pair by chance ("ß“" is DF 93), so
    // one is no proof: UTF-8 wins only where its valid characters outnumber the
    // bytes it cannot read.
    let valid = 0;
    let invalid = 0;
    for (let at = 0; at < utf8.length; at++) {
      const code = utf8.charCodeAt(at);
      if (code === 0xfffd) invalid++;
      else if (code >= 0x80) valid++;
    }
    return valid > invalid ? utf8 : new TextDecoder('windows-1252').decode(data);
  }
}

export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** Counts of `delimiter` outside quotes in each of the first records. */
function countsPerRecord(text: string, delimiter: string): number[] {
  const counts: number[] = [];
  let count = 0;
  let quoted = false;
  for (let i = 0; i < text.length && counts.length < SAMPLE_RECORDS; i++) {
    const ch = text[i];
    if (ch === '"') quoted = !quoted;
    else if (quoted) continue;
    else if (ch === delimiter) count++;
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      counts.push(count);
      count = 0;
    }
  }
  // A last record with no line break is a record, with or without the delimiter.
  if (counts.length < SAMPLE_RECORDS && (count > 0 || /[^\r\n]/.test(text.slice(-1)))) counts.push(count);
  return counts;
}

/**
 * A `.csv` is comma-separated unless its first records agree on semicolons
 * better, as a spreadsheet saved where the comma is the decimal mark writes it.
 * A title or a blank line above the table holds neither, so it has no say.
 * Past one, the delimiter must fit most of the records left: in a file of one
 * column, a value that holds a semicolon is no header.
 */
export function detectDelimiter(text: string): ',' | ';' {
  const commas = countsPerRecord(text, ',');
  const semicolons = countsPerRecord(text, ';');
  let top = 0;
  while (top < SAMPLE_RECORDS && !commas[top] && !semicolons[top]) top++;
  const score = (counts: readonly number[]): number => {
    const first = counts[top] ?? 0;
    if (first === 0) return 0;
    const agreeing = counts.filter((count) => count === first).length;
    if (top > 0 && agreeing * 2 <= counts.length - top) return 0;
    return agreeing * 1_000_000 + first;
  };
  return score(semicolons) > score(commas) ? ';' : ',';
}

const nextTask = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 0); });

export interface ParseOptions {
  /** Records kept past the first, the header; the rest are counted out as truncated. */
  maxRows?: number;
  /** Checked between slices: a parse nobody waits for any more stops. */
  cancelled?(): boolean;
}

/** The records of a delimited text, its first record included, as strings. */
export async function parseDelimited(input: string, delimiter: Delimiter, options: ParseOptions = {}): Promise<Table> {
  const text = stripBom(input);
  const limit = (options.maxRows ?? MAX_ROWS) + 1;
  const rows: string[][] = [];
  let columns = 0;
  let row: string[] = [];
  let field = '';
  let quoted = false;
  // Whether the record under way has begun, so a final line break makes no empty record.
  let started = false;
  let truncated = false;
  let nextYield = SLICE;

  const endRecord = (): void => {
    row.push(field);
    field = '';
    if (row.length > columns) columns = row.length;
    rows.push(row);
    row = [];
    started = false;
  };

  let i = 0;
  while (i < text.length) {
    if (i >= nextYield) {
      nextYield = i + SLICE;
      await nextTask();
      if (options.cancelled?.()) break;
    }
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        quoted = false;
        i++;
        continue;
      }
      // Copy the run up to the next quote at once: a quoted field may be long.
      const close = text.indexOf('"', i);
      const end = close === -1 ? text.length : close;
      field += text.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '"' && field === '') {
      quoted = true;
      started = true;
      i++;
      continue;
    }
    if (ch === delimiter) {
      row.push(field);
      field = '';
      started = true;
      i++;
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      endRecord();
      i += ch === '\r' && text[i + 1] === '\n' ? 2 : 1;
      if (rows.length >= limit) {
        truncated = i < text.length;
        break;
      }
      continue;
    }
    // Unquoted text: take the run up to the next delimiter, quote or line break.
    let end = i + 1;
    while (end < text.length) {
      const next = text[end];
      if (next === delimiter || next === '\n' || next === '\r' || next === '"') break;
      end++;
    }
    // A quote not at a field's start is part of the field.
    if (end < text.length && text[end] === '"') end++;
    field += text.slice(i, end);
    started = true;
    i = end;
  }
  if (!truncated && (started || field !== '' || row.length > 0)) endRecord();
  return { rows, columns, truncated };
}
