import { useState } from 'react';
import { formatSize } from '../../fileView';
import { EmptyFile, extensionOf, fileName, MediaBar, useBlobUrl, useLiveBytes } from '../media';
import type { ViewerProps } from '../types';

/**
 * A video, in a <video> with the browser's own controls, from a blob: URL of
 * its bytes. It never starts by itself. A file Chromium cannot decode (a
 * QuickTime file in ProRes or HEVC, say) is the shell's error state.
 */

/**
 * QuickTime and MP4 share one container, which Chromium reads under the MP4
 * type and may refuse under video/quicktime; whether it plays is then up to
 * the codec inside.
 */
const TYPES: Readonly<Record<string, string>> = { mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/mp4', webm: 'video/webm' };

/** 65.4 → `1:05`, 3725 → `1:02:05`; undefined for a length the file does not give. */
function formatDuration(seconds: number): string | undefined {
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
  const whole = Math.floor(seconds);
  const s = String(whole % 60).padStart(2, '0');
  const m = Math.floor(whole / 60) % 60;
  const h = Math.floor(whole / 3600);
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

interface Metadata { duration?: string; width: number; height: number }

export default function VideoViewer({ path, file, readBytes, onError }: ViewerProps): JSX.Element {
  const bytes = useLiveBytes({ path, file, readBytes });
  const name = fileName(path);
  const url = useBlobUrl(bytes, TYPES[extensionOf(path)] ?? (file.kind === 'bytes' ? file.contentType : ''));
  const [meta, setMeta] = useState<Metadata>();

  if (bytes !== undefined && bytes.length === 0) return <EmptyFile kind="video" />;

  const pixels = meta && meta.width > 0 && meta.height > 0 ? `${meta.width} × ${meta.height} px` : undefined;
  return (
    <div className="pv-media pv-video">
      <MediaBar label="Video" facts={[meta?.duration, pixels, bytes ? formatSize(bytes.length) : undefined]} />
      <div className="pv-video-stage">
        {url && (
          <video
            key={url}
            className="preview-foreign"
            src={url}
            controls
            preload="metadata"
            aria-label={name}
            onLoadedMetadata={(event) => {
              const el = event.currentTarget;
              setMeta({ duration: formatDuration(el.duration), width: el.videoWidth, height: el.videoHeight });
            }}
            onError={() => onError('This video cannot be played here. Its format or codec may not be one this app supports.')}
          />
        )}
      </div>
    </div>
  );
}
