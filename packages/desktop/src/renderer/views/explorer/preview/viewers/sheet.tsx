import type { ViewerProps } from '../types';

/** A stub until the spreadsheet and CSV viewer lands: it draws what the tab showed before previews. */
export default function SheetViewer({ fallback }: ViewerProps): JSX.Element {
  return <>{fallback}</>;
}
