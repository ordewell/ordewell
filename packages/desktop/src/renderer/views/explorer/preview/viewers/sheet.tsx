import { useEffect, useId, useState } from 'react';
import { FileSpreadsheet } from 'lucide-react';
import { EmptyState, Tabs } from '@ordewell/ui/design';
import { PreviewSkeleton } from '../shell';
import { detectDelimiter, parseDelimited, stripBom } from '../sheet/delimited';
import { Grid } from '../sheet/Grid';
import { readWorkbookOffThread } from '../sheet/loadWorkbook';
import { MAX_ROWS, type Table } from '../sheet/table';
import type { ViewerProps } from '../types';
import '../sheet/sheet.css';

/**
 * Spreadsheets and delimited text in one read-only grid (ADR-0064, Previews):
 * a workbook's sheets, read by SheetJS off the window's thread, with a tab
 * each; a CSV or TSV parsed here, its first row the header. A file past the
 * row cap shows its first rows and says so.
 */

/** How much of a .csv its delimiter is guessed from. */
const DELIMITER_SAMPLE = 64 * 1024;

interface Sheet extends Table { name: string }

type State = { status: 'loading' } | { status: 'ready'; sheets: Sheet[] };

function extensionOf(path: string): string {
  return path.slice(path.lastIndexOf('.') + 1).toLowerCase();
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

const DELIMITED = new Set(['csv', 'tsv']);

export default function SheetViewer({ path, file, onError }: ViewerProps): JSX.Element {
  const extension = extensionOf(path);
  const delimited = DELIMITED.has(extension);
  const [state, setState] = useState<State>({ status: 'loading' });
  const [chosen, setChosen] = useState(0);
  const panelId = useId();

  useEffect(() => {
    let live = true;
    let cancel = (): void => undefined;
    setState({ status: 'loading' });
    const fail = (error: unknown): void => { if (live) onError(error instanceof Error ? error.message : String(error)); };
    if (delimited) {
      // A text read, or bytes when the file is past the text read's cap; TextDecoder drops a BOM.
      const text = file.kind === 'text' ? file.text : new TextDecoder('utf-8').decode(file.data);
      const delimiter = extension === 'tsv' ? '\t' : detectDelimiter(stripBom(text.slice(0, DELIMITER_SAMPLE)));
      parseDelimited(text, delimiter, { cancelled: () => !live }).then(
        (table) => { if (live) setState({ status: 'ready', sheets: [{ name: baseName(path), ...table }] }); },
        fail,
      );
    } else if (file.kind === 'bytes') {
      const read = readWorkbookOffThread(file.data, extension);
      cancel = read.cancel;
      read.sheets.then((sheets) => { if (live) setState({ status: 'ready', sheets }); }, fail);
    } else {
      onError('This file is not a workbook.');
    }
    return () => {
      live = false;
      cancel();
    };
  }, [file, path, extension, delimited, onError]);

  // The file changed: its first sheet, unless the one shown is still there.
  useEffect(() => { setChosen(0); }, [file]);

  if (state.status === 'loading') return <PreviewSkeleton label={`Loading ${baseName(path)}`} />;
  const { sheets } = state;
  const sheet = sheets[Math.min(chosen, sheets.length - 1)];
  const empty = (title: string): JSX.Element => (
    <div className="fv-state"><EmptyState icon={FileSpreadsheet} title={title} /></div>
  );
  if (!sheet) return <div className="sv">{empty(delimited ? 'This file is empty' : 'This workbook has no sheets')}</div>;

  const noRows = sheet.rows.length === 0 || sheet.rows.every((row) => row.length === 0);
  return (
    <div className="sv">
      {!delimited && (
        <Tabs
          label="Sheets"
          panelId={panelId}
          tabs={sheets.map((s, at) => ({ id: String(at), label: s.name }))}
          active={String(sheets.indexOf(sheet))}
          onSelect={(id) => setChosen(Number(id))}
        />
      )}
      {sheet.truncated && (
        <p className="sv-notice" role="note">
          Showing the first {MAX_ROWS.toLocaleString()} rows. Open the file in an editor to see the rest.
        </p>
      )}
      <div id={panelId} className="sv" role={delimited ? undefined : 'tabpanel'} aria-label={delimited ? undefined : sheet.name}>
        {noRows
          ? empty(delimited ? 'This file is empty' : 'This sheet is empty')
          : <Grid key={delimited ? 'file' : `sheet-${sheets.indexOf(sheet)}`} table={sheet} header={delimited ? 'first-row' : 'letters'} label={delimited ? baseName(path) : sheet.name} />}
      </div>
    </div>
  );
}
