import type { SheetTable } from './workbook';

/**
 * Reads a workbook off the window's thread: SheetJS parses a whole file at
 * once, which for a large one would hold every click and key for seconds. The
 * worker is a file of the app, so `script-src 'self'` serves it (csp.ts).
 */

export interface WorkbookRequest { data: Uint8Array; extension: string }
export type WorkbookReply = { ok: true; sheets: SheetTable[] } | { ok: false; message?: string };

/** Said when the reader fails in a way it has no words for. */
export const UNREADABLE = 'This file could not be read as a workbook.';
/** Past this, a read is given up: a damaged file can keep the reader busy without end. */
export const READ_TIMEOUT_MS = 60_000;

export interface WorkbookRead {
  sheets: Promise<SheetTable[]>;
  /** Stops the read: the tab closed or the file changed. */
  cancel(): void;
}

function readInline(data: Uint8Array, extension: string): WorkbookRead {
  let cancelled = false;
  const sheets = import('./workbook').then(({ readWorkbook, WorkbookError }) => {
    if (cancelled) return [];
    try {
      return readWorkbook(data, extension);
    } catch (error) {
      throw new Error(error instanceof WorkbookError ? error.message : UNREADABLE);
    }
  });
  return { sheets, cancel: () => { cancelled = true; } };
}

export function readWorkbookOffThread(data: Uint8Array, extension: string): WorkbookRead {
  // A unit test's DOM has no Worker; the window always has one.
  if (typeof Worker === 'undefined') return readInline(data, extension);
  const worker = new Worker(new URL('./workbook.worker.ts', import.meta.url), { type: 'module', name: 'Workbook reader' });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    worker.terminate();
  };
  const sheets = new Promise<SheetTable[]>((resolve, reject) => {
    timer = setTimeout(() => { stop(); reject(new Error('This workbook took too long to read. It may be damaged.')); }, READ_TIMEOUT_MS);
    worker.onmessage = (event: MessageEvent<WorkbookReply>) => {
      stop();
      if (event.data.ok) resolve(event.data.sheets);
      else reject(new Error(event.data.message ?? UNREADABLE));
    };
    worker.onerror = () => { stop(); reject(new Error(UNREADABLE)); };
    // Copied, not transferred: the tab keeps the file's bytes, and the worker's copy goes when it ends.
    const request: WorkbookRequest = { data, extension };
    worker.postMessage(request);
  });
  return { sheets, cancel: stop };
}
