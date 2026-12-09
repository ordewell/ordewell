import type { ViewerProps } from '../types';

/** A stub until the video viewer lands: it draws what the tab showed before previews. */
export default function VideoViewer({ fallback }: ViewerProps): JSX.Element {
  return <>{fallback}</>;
}
