import { readFileSync } from 'node:fs';
import path from 'node:path';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { utils, write, type WorkSheet } from 'xlsx';
import { registerFrameCommands } from '../../../../frame/commands';
import { Frame } from '../../../../frame/Frame';
import { FrameProvider, FrameStore } from '../../../../frame/store';
import { CONNECTED, installBridge, type Call, type Harness } from '../../../../test/explorerHarness';
import { editors } from '../../../../test/monacoMock';
import { registerViews } from '../../../index';
import { tabKey } from '../../../../frame/layout';
import { clearDraft, setDraft } from '../../drafts';
import { openFile } from '../../fileTabs';
import { detectDelimiter, parseDelimited } from '../sheet/delimited';
import { columnName, Grid, ROW_HEIGHT } from '../sheet/Grid';
import { readWorkbook, WorkbookError } from '../sheet/workbook';

/**
 * The sheet viewer (docs/adr/surfaces/0064, Previews): delimited text parsed
 * by its own parser, workbooks by SheetJS, both drawn in one virtualized grid,
 * and the file tab around it reading, refusing and refreshing them.
 */

vi.mock('../../../../monaco', async () => (await import('../../../../test/monacoMock')).fakeMonacoModule());

describe('delimited text', () => {
  it('reads quoted fields, a doubled quote and a line break inside quotes', async () => {
    const text = 'Task,Note\r\n"Write the docs, all of them","She said ""yes""\nthen left"\r\nShip,\n';
    const table = await parseDelimited(text, ',');
    expect(table.rows).toEqual([
      ['Task', 'Note'],
      ['Write the docs, all of them', 'She said "yes"\nthen left'],
      ['Ship', ''],
    ]);
    expect(table.columns).toBe(2);
    expect(table.truncated).toBe(false);
  });

  it('drops a UTF-8 byte order mark, so the first header is its own name', async () => {
    const table = await parseDelimited('\uFEFFName,Size\na,1', ',');
    expect(table.rows[0]).toEqual(['Name', 'Size']);
    expect(table.rows[1]).toEqual(['a', '1']);
  });

  it('keeps a quote inside an unquoted field, and reads an unclosed quote to the end', async () => {
    expect((await parseDelimited('5" disk,ok\n"open,end', ',')).rows).toEqual([['5" disk', 'ok'], ['open,end']]);
  });

  it('reads tabs, a lone carriage return as a line break, and short rows', async () => {
    const table = await parseDelimited('a\tb\tc\r1\t2\r\n3', '\t');
    expect(table.rows).toEqual([['a', 'b', 'c'], ['1', '2'], ['3']]);
    expect(table.columns).toBe(3);
  });

  it('keeps the header and the cap\'s rows, and says the rest were left out', async () => {
    const text = `n\n${Array.from({ length: 10 }, (_, at) => String(at)).join('\n')}\n`;
    const table = await parseDelimited(text, ',', { maxRows: 4 });
    expect(table.rows).toEqual([['n'], ['0'], ['1'], ['2'], ['3']]);
    expect(table.truncated).toBe(true);
    expect((await parseDelimited(text, ',', { maxRows: 10 })).truncated).toBe(false);
  });

  it('reads an empty text as no rows', async () => {
    expect(await parseDelimited('', ',')).toEqual({ rows: [], columns: 0, truncated: false });
    expect((await parseDelimited('\uFEFF', ',')).rows).toEqual([]);
  });

  it('gives the event loop back while it parses a large text', async () => {
    const text = `a,b\n${'1,2\n'.repeat(200_000)}`;
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 0);
    const table = await parseDelimited(text, ',', { maxRows: 300_000 });
    clearInterval(timer);
    expect(table.rows).toHaveLength(200_001);
    expect(ticks).toBeGreaterThan(0);
  });
});

describe('the delimiter of a .csv', () => {
  it('is a comma unless the first records agree on semicolons', () => {
    expect(detectDelimiter('a,b,c\n1,2,3\n')).toBe(',');
    expect(detectDelimiter('a;b;c\n1;2;3\n')).toBe(';');
    // A decimal comma in each row, semicolons between the fields.
    expect(detectDelimiter('Name;Price\nTea;1,50\nCake;12,25\n')).toBe(';');
    // Semicolons inside quoted text do not count.
    expect(detectDelimiter('Task,Note\n"a; b; c",x\n"d; e",y\n')).toBe(',');
    // A title above the table has no delimiter of its own, or only inside quotes.
    expect(detectDelimiter('Sales 2026\n\nName;Price\nTea;1,50\nCake;12,25\n')).toBe(';');
    expect(detectDelimiter('"Sales, May"\nName;Price\nTea;1,50\n')).toBe(';');
    expect(detectDelimiter('Sales 2026\nTask,Note\na;b,x\nc,y\n')).toBe(',');
    // A title above a table that holds only its header yet.
    expect(detectDelimiter('Sales 2026\nName;Price\n')).toBe(';');
    expect(detectDelimiter('one column\n')).toBe(',');
    // A file of one column: a later value that holds a semicolon does not make the file a semicolon one.
    expect(detectDelimiter('Comment\nfine; thanks\nok\n')).toBe(',');
    expect(detectDelimiter('Comment\r\nfine; thanks\r\nok')).toBe(',');
    expect(detectDelimiter('')).toBe(',');
  });
});

const FIXTURES = path.resolve(__dirname, '../../../../../../e2e/preview-fixtures');
const fixture = (name: string): Uint8Array => new Uint8Array(readFileSync(path.join(FIXTURES, name)));

/** A workbook written by SheetJS from cells given by hand: formats, a formula with its cached value, a merge, a hidden sheet. */
function richWorkbook(): Uint8Array {
  const sheet: WorkSheet = {
    '!ref': 'A1:C3',
    A1: { t: 's', v: 'Date' }, B1: { t: 's', v: 'Amount' }, C1: { t: 's', v: 'Twice' },
    A2: { t: 'n', v: 45000, z: 'yyyy-mm-dd' }, B2: { t: 'n', v: 1234.5, z: '#,##0.00' }, C2: { t: 'n', v: 2469, f: 'B2*2' },
    A3: { t: 's', v: 'All three' },
    '!merges': [{ s: { r: 2, c: 0 }, e: { r: 2, c: 2 } }],
  };
  const book = utils.book_new();
  utils.book_append_sheet(book, sheet, 'Money');
  utils.book_append_sheet(book, utils.aoa_to_sheet([['secret']]), 'Hidden');
  book.Workbook = { Sheets: [{ name: 'Money', Hidden: 0 }, { name: 'Hidden', Hidden: 1 }] };
  return new Uint8Array(write(book, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer);
}

describe('a workbook', () => {
  it('reads both sheets of the two-sheet fixture, in order, as their cells show', () => {
    const sheets = readWorkbook(fixture('workbook.xlsx'), 'xlsx');
    expect(sheets.map((sheet) => sheet.name)).toEqual(['Tasks', 'Runners']);
    expect(sheets[0]?.rows).toEqual([['Task', 'Status', 'Minutes'], ['Add the parser', 'done', '12'], ['Write the docs', 'running', '5']]);
    expect(sheets[1]?.rows).toEqual([['Runner', 'Model'], ['claude-code', 'opus'], ['codex', 'gpt']]);
    expect(sheets[0]?.columns).toBe(3);
  });

  it('shows dates and numbers as formatted, a formula as its cached value, and keeps merges', () => {
    const [money, ...rest] = readWorkbook(richWorkbook(), 'xlsx');
    expect(rest).toEqual([]);
    // 45000 is 15 March 2023 in Excel's 1900 date system.
    expect(money?.rows).toEqual([['Date', 'Amount', 'Twice'], ['2023-03-15', '1,234.50', '2469'], ['All three']]);
    expect(money?.merges).toEqual([{ top: 2, left: 0, bottom: 2, right: 2 }]);
  });

  it('refuses a damaged workbook in words for the user', () => {
    const torn = fixture('workbook.xlsx').slice(0, 200);
    expect(() => readWorkbook(torn, 'xlsx')).toThrow(WorkbookError);
    expect(() => readWorkbook(new TextEncoder().encode('not a workbook at all'), 'xlsx')).toThrow('This file is not a readable workbook. It may be damaged.');
  });

  it('reads an empty file as no sheets', () => {
    expect(readWorkbook(new Uint8Array(0), 'xlsx')).toEqual([]);
  });
});

const CHECKOUT = { kind: 'checkout' } as const;
const base64 = (data: Uint8Array): string => Buffer.from(data).toString('base64');
const bytesAnswer = (data: Uint8Array, contentType = 'application/octet-stream') => ({ kind: 'bytes', base64: base64(data), contentType, size: data.length });

let store: FrameStore;
let offs: Array<() => void> = [];
beforeEach(() => { offs = []; editors.length = 0; });
afterEach(() => {
  for (const off of offs) off();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

function workspace(content: (call: Call) => unknown): Harness & { writeText: ReturnType<typeof vi.fn> } {
  const harness = installBridge({
    'git.repos': () => ({ repos: [{ repo: '.', branch: 'main', detached: false }] }),
    'sessions.list': () => [],
    'files.tree': () => ({ at: {}, dir: '', entries: [] }),
    'files.content': content,
  });
  const writeText = vi.fn(async () => ({ ok: true }));
  Object.assign(window.ordewell, { clipboard: { readText: vi.fn(), writeText } });
  return { ...harness, writeText };
}

async function mount(): Promise<void> {
  store = new FrameStore({ workspace: '/work/acme', platform: 'linux' });
  offs.push(registerFrameCommands(store), registerViews(store.api));
  render(<FrameProvider value={store}><Frame daemon={CONNECTED} /></FrameProvider>);
}

const open = (file: string): void => act(() => openFile(store.api, '.', file, CHECKOUT, { preview: false }));
const cellTexts = (grid: HTMLElement): string[][] => within(grid).getAllByRole('row').map((row) => [...row.children].map((cell) => cell.textContent ?? ''));

describe('the sheet viewer in a file tab', () => {
  it('opens a CSV on its grid: the first row the header, quoted fields whole, rows numbered', async () => {
    workspace(() => ({ kind: 'text', text: readFileSync(path.join(FIXTURES, 'tasks.csv'), 'utf8'), hash: 'h', size: 80 }));
    await mount();
    open('previews/tasks.csv');
    const grid = await screen.findByRole('grid', { name: 'tasks.csv' });
    expect(cellTexts(grid)).toEqual([
      ['', 'Task', 'Status', 'Minutes'],
      ['1', 'Add the parser', 'done', '12'],
      ['2', 'Write the docs, all of them', 'running', '5'],
    ]);
    expect(screen.getByText('2 rows, 3 columns')).toBeInTheDocument();
    expect(document.querySelector('[data-preview-kind="sheet"]')).not.toBeNull();
  });

  it('reads a semicolon CSV with a BOM, and selects and copies a cell from the keyboard', async () => {
    const harness = workspace(() => ({ kind: 'text', text: '\uFEFFName;Price\nTea;1,50\nCake;12,25\n', hash: 'h', size: 40 }));
    await mount();
    open('prices.csv');
    const grid = await screen.findByRole('grid', { name: 'prices.csv' });
    expect(within(grid).getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual(['', 'Name', 'Price']);
    grid.focus();
    fireEvent.keyDown(grid, { key: 'ArrowDown' });
    fireEvent.keyDown(grid, { key: 'ArrowRight' });
    fireEvent.keyDown(grid, { key: 'ArrowDown' });
    expect(screen.getByText('Row 2, Price')).toBeInTheDocument();
    const active = document.getElementById(grid.getAttribute('aria-activedescendant') ?? '');
    expect(active).toHaveTextContent('12,25');
    expect(active).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(grid, { key: 'c', ctrlKey: true });
    await waitFor(() => expect(harness.writeText).toHaveBeenCalledWith('12,25'));
    fireEvent.click(screen.getByRole('button', { name: 'Copy cell' }));
    await waitFor(() => expect(harness.writeText).toHaveBeenCalledTimes(2));
  });

  it('shows a cell\'s full text when it is selected or cut short', async () => {
    const long = `${'word '.repeat(80)}end`;
    workspace(() => ({ kind: 'text', text: `Note\n"${long}"\n`, hash: 'h', size: 500 }));
    await mount();
    open('notes.csv');
    const grid = await screen.findByRole('grid', { name: 'notes.csv' });
    const cell = within(grid).getAllByRole('gridcell')[0] as HTMLElement;
    expect(cell).toHaveAttribute('title', long);
    fireEvent.mouseDown(cell);
    expect(document.querySelector('.sg-value')).toHaveTextContent(long);
  });

  it('says an empty CSV is empty', async () => {
    workspace(() => ({ kind: 'text', text: '', hash: 'h', size: 0 }));
    await mount();
    open('empty.csv');
    expect(await screen.findByText('This file is empty')).toBeInTheDocument();
  });

  it('reads a CSV past the text read\'s cap as bytes', async () => {
    const harness = workspace(({ params }) => (params.encoding === 'base64'
      ? bytesAnswer(new TextEncoder().encode('a,b\n1,2\n'), 'text/csv')
      : { kind: 'too-large', size: 2 * 1024 * 1024, limit: 1024 * 1024 }));
    await mount();
    open('big.csv');
    const grid = await screen.findByRole('grid', { name: 'big.csv' });
    expect(cellTexts(grid)).toEqual([['', 'a', 'b'], ['1', '1', '2']]);
    expect(harness.callsTo('files.content').map((call) => call.params.encoding)).toEqual([undefined, 'base64']);
  });

  it('reads a UTF-8 CSV past the text read\'s cap as UTF-8 when one byte of it is not', async () => {
    // Cut mid-character: one stray lead byte after the last line.
    const data = Uint8Array.from([...new TextEncoder().encode('Name,City\nZoë,Köln\nRenée,Zürich\n'), 0xe2]);
    workspace(({ params }) => (params.encoding === 'base64'
      ? bytesAnswer(data, 'text/csv')
      : { kind: 'too-large', size: 2 * 1024 * 1024, limit: 1024 * 1024 }));
    await mount();
    open('people.csv');
    const grid = await screen.findByRole('grid', { name: 'people.csv' });
    expect(cellTexts(grid)).toEqual([['', 'Name', 'City'], ['1', 'Zoë', 'Köln'], ['2', 'Renée', 'Zürich'], ['3', '\uFFFD', '']]);
  });

  it('reads a Windows-1252 CSV as Windows-1252 when two of its bytes happen to be valid UTF-8', async () => {
    // "ß“" is DF 93 in Windows-1252, which is also the UTF-8 for "ߓ".
    const cp1252 = (text: string): Uint8Array => Uint8Array.from([...text].map((ch) => ({ '„': 0x84, '“': 0x93 } as Record<string, number>)[ch] ?? ch.charCodeAt(0)));
    const data = cp1252('Name;Kommentar\nMüller;„Viel Spaß“\nKöln;schön\n');
    workspace(({ params }) => (params.encoding === 'base64' ? bytesAnswer(data, 'text/csv') : { kind: 'binary', size: data.length }));
    await mount();
    open('umfrage.csv');
    const grid = await screen.findByRole('grid', { name: 'umfrage.csv' });
    expect(cellTexts(grid)).toEqual([['', 'Name', 'Kommentar'], ['1', 'Müller', '„Viel Spaß“'], ['2', 'Köln', 'schön']]);
  });

  it('shows the binary notice, not a grid, for a zip named .csv', async () => {
    const zip = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00, 0x08, 0x00, 0x00, 0x00, 0x21, 0x00, ...new TextEncoder().encode('[Content_Types].xml')]);
    workspace(({ params }) => (params.encoding === 'base64' ? bytesAnswer(zip) : { kind: 'binary', size: zip.length }));
    await mount();
    open('export.csv');
    expect(await screen.findByText(`This is a binary file (${zip.length} B), so it is not shown.`)).toBeInTheDocument();
    expect(screen.queryByRole('grid')).toBeNull();
  });

  it('says a CSV that turned binary on disk is binary, rather than drawing it', async () => {
    let disk = new TextEncoder().encode('a,b\n1,2\n');
    const harness = workspace(({ params }) => (params.encoding === 'base64'
      ? { ...bytesAnswer(disk, 'text/csv'), hash: String(disk.length) }
      : { kind: 'text', text: 'a,b\n1,2\n', hash: '8', size: 8 }));
    await mount();
    open('turned.csv');
    await screen.findByRole('grid', { name: 'turned.csv' });
    disk = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]);
    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(harness.callsTo('files.content')).toHaveLength(2));
    expect(await screen.findByText('This is a binary file, so it is not shown.')).toBeInTheDocument();
    expect(screen.queryByRole('grid')).toBeNull();
  });

  it('still refuses a CSV past its own cap', async () => {
    workspace(() => ({ kind: 'too-large', size: 30 * 1024 * 1024, limit: 1024 * 1024 }));
    await mount();
    open('huge.csv');
    expect(await screen.findByText('This file is 30.0 MB, over the 1.0 MB the preview opens.')).toBeInTheDocument();
  });

  it('shows the first 100,000 rows of a longer file, and says so', async () => {
    const text = `n\n${'1\n'.repeat(100_005)}`;
    workspace(() => ({ kind: 'text', text, hash: 'h', size: text.length }));
    await mount();
    open('long.csv');
    expect(await screen.findByText('Showing the first 100,000 rows. Open the file in an editor to see the rest.')).toBeInTheDocument();
    expect(screen.getByText('100,000 rows, 1 column')).toBeInTheDocument();
  });

  it('opens a workbook on its first sheet, and switches sheets with the tabs', async () => {
    const harness = workspace(() => bytesAnswer(fixture('workbook.xlsx')));
    await mount();
    open('previews/workbook.xlsx');
    const tabs = await screen.findByRole('tablist', { name: 'Sheets' });
    expect(within(tabs).getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['Tasks', 'Runners']);
    expect(within(tabs).getByRole('tab', { name: 'Tasks' })).toHaveAttribute('aria-selected', 'true');
    let grid = screen.getByRole('grid', { name: 'Tasks' });
    expect(cellTexts(grid)).toEqual([
      ['', 'A', 'B', 'C'],
      ['1', 'Task', 'Status', 'Minutes'],
      ['2', 'Add the parser', 'done', '12'],
      ['3', 'Write the docs', 'running', '5'],
    ]);
    expect(harness.callsTo('files.content')[0]?.params).toMatchObject({ path: 'previews/workbook.xlsx', encoding: 'base64' });

    fireEvent.click(within(tabs).getByRole('tab', { name: 'Runners' }));
    grid = screen.getByRole('grid', { name: 'Runners' });
    expect(cellTexts(grid)[2]).toEqual(['2', 'claude-code', 'opus']);
    fireEvent.mouseDown(within(grid).getByText('opus'));
    expect(screen.getByText('B2')).toBeInTheDocument();
    // No Source toggle: a workbook has only its preview.
    expect(within(document.querySelector<HTMLElement>('.ft') as HTMLElement).queryByRole('button', { name: 'Source' })).toBeNull();
  });

  it('shows a damaged workbook as the error state, with Open in editor', async () => {
    const harness = workspace(() => bytesAnswer(fixture('workbook.xlsx').slice(0, 300)));
    await mount();
    open('torn.xlsx');
    expect(await screen.findByText('This file is not a readable workbook. It may be damaged.')).toBeInTheDocument();
    expect(screen.getByText('The preview could not be shown')).toBeInTheDocument();
    fireEvent.click(within(document.querySelector<HTMLElement>('.fv-state') as HTMLElement).getByRole('button', { name: 'Open in editor' }));
    expect(harness.shell.openInEditor).toHaveBeenCalledWith({ repo: '.', path: 'torn.xlsx' });
  });

  it('says an empty workbook file has no sheets', async () => {
    workspace(() => bytesAnswer(new Uint8Array(0)));
    await mount();
    open('blank.xlsx');
    expect(await screen.findByText('This workbook has no sheets')).toBeInTheDocument();
  });

  it('draws the file again when it changed on disk, and keeps the selection when it did not', async () => {
    let disk = 'a,b\n1,2\n';
    // The text itself stands for its hash, and the daemon answers `unchanged` to a read that names it (live.ts).
    const harness = workspace(({ params }) => {
      if (params.encoding !== 'base64') return { kind: 'text', text: disk, hash: disk, size: disk.length };
      return params.unlessHash === disk
        ? { kind: 'unchanged', hash: disk, size: disk.length }
        : { ...bytesAnswer(new TextEncoder().encode(disk), 'text/csv'), hash: disk };
    });
    await mount();
    open('live.csv');
    const grid = await screen.findByRole('grid', { name: 'live.csv' });
    // The text read's hash says the grid is the file on disk: no second read to find out.
    expect(harness.callsTo('files.content').map((call) => call.params.encoding)).toEqual([undefined]);
    fireEvent.mouseDown(within(grid).getByText('2'));
    expect(screen.getByText('Row 1, b')).toBeInTheDocument();

    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(harness.callsTo('files.content')).toHaveLength(2));
    expect(harness.callsTo('files.content')[1]?.params).toMatchObject({ encoding: 'base64', unlessHash: 'a,b\n1,2\n' });
    expect(screen.getByText('Row 1, b')).toBeInTheDocument();

    disk = 'a,b\n1,2\n3,4\n';
    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(within(screen.getByRole('grid', { name: 'live.csv' })).getByText('4')).toBeInTheDocument());
    // Counted for the bar in an effect after the grid is drawn.
    expect(await screen.findByText('2 rows, 2 columns')).toBeInTheDocument();
    expect(harness.callsTo('files.content')).toHaveLength(3);
  });

  it('leaves an unsaved buffer drawn when the file on disk changes', async () => {
    // Edits typed in the source and not saved (drafts.ts), over a file on disk that changes.
    const key = tabKey({ kind: 'file', id: 'draft.csv', scope: { kind: 'checkout' } });
    setDraft(key, { text: 'a,b\n9,9\n', baseHash: 'h' });
    const harness = workspace(({ params }) => (params.encoding === 'base64'
      ? { ...bytesAnswer(new TextEncoder().encode('a,b\n5,6\n'), 'text/csv'), hash: 'h2' }
      : { kind: 'text', text: 'a,b\n1,2\n', hash: 'h', size: 8 }));
    try {
      await mount();
      open('draft.csv');
      await screen.findByRole('grid', { name: 'draft.csv' });
      act(() => { window.dispatchEvent(new Event('focus')); });
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 20); }); });
      expect(harness.callsTo('files.content')).toHaveLength(1);
      expect(within(screen.getByRole('grid', { name: 'draft.csv' })).getAllByText('9')).toHaveLength(2);
    } finally {
      clearDraft(key);
    }
  });

  it('reads a workbook again on focus, and stays on the sheet shown', async () => {
    let disk = fixture('workbook.xlsx');
    const harness = workspace(() => bytesAnswer(disk));
    await mount();
    open('live.xlsx');
    const tabs = await screen.findByRole('tablist', { name: 'Sheets' });
    fireEvent.click(within(tabs).getByRole('tab', { name: 'Runners' }));
    expect(harness.callsTo('files.content')).toHaveLength(1);

    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(harness.callsTo('files.content')).toHaveLength(2));
    expect(screen.getByRole('grid', { name: 'Runners' })).toBeInTheDocument();

    const book = utils.book_new();
    utils.book_append_sheet(book, utils.aoa_to_sheet([['Tasks sheet']]), 'Tasks');
    utils.book_append_sheet(book, utils.aoa_to_sheet([['Runner'], ['pi']]), 'Runners');
    disk = new Uint8Array(write(book, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer);
    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(within(screen.getByRole('grid', { name: 'Runners' })).getByText('pi')).toBeInTheDocument());
  });
});

describe('the grid', () => {
  it('draws only the rows in view, and the ones scrolled to', () => {
    const rows = [['n', 'square'], ...Array.from({ length: 10_000 }, (_, at) => [String(at), String(at * at)])];
    const box = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(26 + 10 * ROW_HEIGHT);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
    render(<Grid table={{ rows, columns: 2, truncated: false }} header="first-row" label="Squares" />);
    const grid = screen.getByRole('grid', { name: 'Squares' });
    expect(grid).toHaveAttribute('aria-rowcount', '10001');
    // Ten rows in view, and a few past the edge; the header row besides.
    const drawn = within(grid).getAllByRole('row').length - 1;
    expect(drawn).toBeGreaterThanOrEqual(10);
    expect(drawn).toBeLessThan(40);
    expect(within(grid).queryByText('25000000')).toBeNull();

    grid.scrollTop = 5000 * ROW_HEIGHT;
    fireEvent.scroll(grid);
    expect(within(grid).getByText('25000000')).toBeInTheDocument();
    expect(within(grid).queryByText('square')).toBeInTheDocument();
    expect(within(grid).getAllByRole('row').length - 1).toBeLessThan(40);
    expect(box).toHaveBeenCalled();
  });

  it('draws only the columns in view of a wide sheet, and names them by letter', () => {
    const rows = [Array.from({ length: 200 }, (_, at) => `c${at}`)];
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(200);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400);
    render(<Grid table={{ rows, columns: 200, truncated: false }} header="letters" label="Wide" />);
    const grid = screen.getByRole('grid', { name: 'Wide' });
    expect(within(grid).getAllByRole('columnheader').length).toBeLessThan(20);
    expect(within(grid).getByText('A')).toBeInTheDocument();
    grid.scrollLeft = 150 * 56;
    fireEvent.scroll(grid);
    expect(within(grid).queryByText('A')).toBeNull();
    expect(within(grid).getByText('c150')).toBeInTheDocument();
  });

  it('draws a merged cell\'s text across its columns', () => {
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(200);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
    const merges = [{ top: 0, left: 0, bottom: 0, right: 2 }];
    render(<Grid table={{ rows: [['Title'], ['a', 'b', 'c']], columns: 3, truncated: false, merges }} header="letters" label="Merged" />);
    const grid = screen.getByRole('grid', { name: 'Merged' });
    const title = within(grid).getByText('Title');
    const [a, b, c] = ['a', 'b', 'c'].map((text) => within(grid).getByText(text));
    expect(parseFloat(title.style.width)).toBe(parseFloat(a?.style.width ?? '') + parseFloat(b?.style.width ?? '') + parseFloat(c?.style.width ?? ''));
    // The first row holds the merged cell alone.
    expect(within(within(grid).getAllByRole('row')[1] as HTMLElement).getAllByRole('gridcell')).toHaveLength(1);
  });

  it('names columns as a spreadsheet does', () => {
    expect([0, 1, 25, 26, 27, 51, 52, 701, 702].map(columnName)).toEqual(['A', 'B', 'Z', 'AA', 'AB', 'AZ', 'BA', 'ZZ', 'AAA']);
  });
});
