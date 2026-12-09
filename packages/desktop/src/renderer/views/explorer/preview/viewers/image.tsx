import type { ViewerProps } from '../types';

/** A stub until the image viewer lands: it draws what the tab showed before previews. */
export default function ImageViewer({ fallback }: ViewerProps): JSX.Element {
  return <>{fallback}</>;
}
