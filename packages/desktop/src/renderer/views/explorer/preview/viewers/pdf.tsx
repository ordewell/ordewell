import type { ViewerProps } from '../types';

/** A stub until the pdf viewer lands: it draws what the tab showed before previews. */
export default function PdfViewer({ fallback }: ViewerProps): JSX.Element {
  return <>{fallback}</>;
}
