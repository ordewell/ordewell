import { uiText } from '@ordewell/core/plan-utils';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { FileText, Plus } from 'lucide-react';
import { MAX_ATTACHMENTS_PER_MESSAGE } from '@ordewell/core/plan-utils';
import { FileDraft, PREVIEW_SIDE, type DraftFile, type FileDraftView, type FilePort } from '../fileDraft';

/** Why a composer holding `over` files more than a message takes cannot send. */
export const tooManyToSend = (over: number): string => uiText('A message takes at most {mAX_ATTACHMENTS_PER_MESSAGE} files: remove {over} to send.', { mAX_ATTACHMENTS_PER_MESSAGE: MAX_ATTACHMENTS_PER_MESSAGE, over });

const NOTHING: FileDraftView = { files: [], problems: [], picking: false };
const never = (): (() => void) => () => undefined;

/** The files of the composer it is called in, where its surface holds files itself; a send still under way ends with the composer. */
export function useFileDraft(port: FilePort | undefined): { draft: FileDraft | undefined; view: FileDraftView } {
  const [draft] = useState(() => port && new FileDraft(port));
  useEffect(() => () => draft?.cancel(), [draft]);
  return { draft, view: useSyncExternalStore(draft?.subscribe ?? never, draft?.getSnapshot ?? (() => NOTHING)) };
}

/** The one button that adds photos and PDFs: the surface asks from where. */
export function AddFiles({ draft, view, disabled = false }: { draft: FileDraft; view: FileDraftView; disabled?: boolean }): JSX.Element {
  return (
    <button type="button" className="add-files" aria-label={uiText("Add photos or files")} aria-busy={view.picking} disabled={disabled || view.picking || view.sending !== undefined}
      // The keyboard stays as it is: the field keeps its focus.
      onMouseDown={(event) => event.preventDefault()} onClick={(event) => { void draft.pick(event.currentTarget); }}>
      <Plus size={18} aria-hidden="true" />
    </button>
  );
}

/** What is attached, each with its picture, how much of it has gone and a way to take it off, and what is said of them. */
export function DraftFiles({ draft, view, note, sayTooMany = false }: { draft: FileDraft; view: FileDraftView; note?: string; /** For a composer that says nothing of too many files itself. */ sayTooMany?: boolean }): JSX.Element | null {
  const { files, sending } = view;
  const over = files.length - MAX_ATTACHMENTS_PER_MESSAGE;
  const problems = sayTooMany && over > 0 ? [...view.problems, tooManyToSend(over)] : view.problems;
  if (files.length === 0 && problems.length === 0) return null;
  return (
    <div className="draft-files">
      {files.length > 0 && (
        <ul aria-label={uiText("Attached files")}>
          {files.map((file) => (
            <li key={file.id} className="draft-file" aria-busy={file.preparing || file.sent !== undefined}>
              <Preview file={file} />
              <span className="draft-file-name">{file.name}</span>
              {sending && <progress max={1} value={file.kept && file.sent === undefined ? 1 : file.sent ?? 0} aria-label={uiText('{name} sent', { name: file.name })} />}
              <button type="button" className="draft-file-remove" aria-label={`Remove ${file.name}`} onClick={() => draft.remove(file.id)}>×</button>
            </li>
          ))}
        </ul>
      )}
      {note && files.length > 0 && !sending && <p className="draft-files-note">{note}</p>}
      {sending && <p className="draft-files-note" role="status">{sending === 'waiting' ? uiText("No connection. This goes when it is back.") : uiText("Sending the files…")}</p>}
      {problems.length > 0 && <p className="draft-files-problem" role="alert">{problems.join(' ')}</p>}
    </div>
  );
}

/** Drawn, and not shown as an image: the phone's page may load none. */
function Preview({ file }: { file: DraftFile }): JSX.Element {
  const canvas = useRef<HTMLCanvasElement>(null);
  const { preview, preparing } = file;
  useEffect(() => {
    if (!preview) return;
    const pixels = Uint8ClampedArray.from(atob(preview), (c) => c.charCodeAt(0));
    canvas.current?.getContext('2d')?.putImageData(new ImageData(pixels, PREVIEW_SIDE, PREVIEW_SIDE), 0, 0);
  }, [preview]);
  return (
    <span className="draft-file-preview" aria-hidden="true">
      {preparing ? <span className="chat-msg-spinner" /> : preview ? <canvas ref={canvas} width={PREVIEW_SIDE} height={PREVIEW_SIDE} /> : <FileText size={18} />}
    </span>
  );
}
