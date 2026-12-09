import type { ViewerProps } from '../types';

/** A stub until the docx viewer lands: it draws what the tab showed before previews. */
export default function DocxViewer({ fallback }: ViewerProps): JSX.Element {
  return <>{fallback}</>;
}
