import { readWorkbook, WorkbookError } from './workbook';
import type { WorkbookReply, WorkbookRequest } from './loadWorkbook';

// The worker's global scope, typed by hand: the renderer compiles with the DOM lib, not WebWorker's.
const scope = self as unknown as { onmessage: ((event: MessageEvent<WorkbookRequest>) => void) | null; postMessage(reply: WorkbookReply): void };

scope.onmessage = (event) => {
  try {
    scope.postMessage({ ok: true, sheets: readWorkbook(event.data.data, event.data.extension) });
  } catch (error) {
    scope.postMessage({ ok: false, message: error instanceof WorkbookError ? error.message : undefined });
  }
};
