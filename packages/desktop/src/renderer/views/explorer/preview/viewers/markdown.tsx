import type { ViewerProps } from '../types';

/** A stub until the markdown viewer lands: it draws what the tab showed before previews. */
export default function MarkdownViewer({ fallback }: ViewerProps): JSX.Element {
  return <>{fallback}</>;
}
