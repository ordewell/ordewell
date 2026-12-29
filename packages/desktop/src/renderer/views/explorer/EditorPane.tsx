import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import { FileWarning } from 'lucide-react';
import { EmptyState } from '@ordewell/ui/design';
import { createEditor, loadMonaco, type EditorHandle } from '../../monaco';
import { EditorSkeleton } from './fileView';

export interface EditorPaneProps {
  /** Names the buffer: a tab's key, so a file in both split panes is one, and one open in two scopes is two. */
  modelKey: string;
  path: string;
  /** The text to show; a change replaces the buffer (a reload), it does not fire `onChange`. */
  text: string;
  /** Counts the reloads: one that brings the `text` there was before the edits replaces the buffer too. */
  reloads?: number;
  readOnly: boolean;
  onChange?(text: string): void;
  onSave?(): void;
  /** Mod+Shift+V inside the editor; given only for a file with a source/preview toggle. Read once, when the editor is made. */
  onTogglePreview?(): void;
  handle: MutableRefObject<EditorHandle | undefined>;
  /** Called once the editor exists, so the tab can reveal a line or focus it. */
  onReady?(handle: EditorHandle): void;
}

/** One Monaco editor in a div; Monaco itself loads on the first one (monaco/index.ts). */
export function EditorPane({ modelKey, path, text, reloads, readOnly, onChange, onSave, onTogglePreview, handle, onReady }: EditorPaneProps): JSX.Element {
  const host = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState<string>();
  const [ready, setReady] = useState(false);
  // Callbacks change every render; the editor is made once and calls the latest.
  const callbacks = useRef({ onChange, onSave, onReady, onTogglePreview });
  callbacks.current = { onChange, onSave, onReady, onTogglePreview };
  // Monaco loads asynchronously: what it opens with is what the props say by then.
  const latest = useRef({ text, readOnly });
  latest.current = { text, readOnly };

  useEffect(() => {
    let disposed = false;
    setReady(false);
    setFailed(undefined);
    let created: EditorHandle | undefined;
    loadMonaco().then(
      (monaco) => {
        if (disposed || !host.current) return;
        created = createEditor(monaco, host.current, {
          source: { key: modelKey, path, text: latest.current.text },
          readOnly: latest.current.readOnly,
          onChange: (value) => callbacks.current.onChange?.(value),
          onSave: () => callbacks.current.onSave?.(),
          ...(callbacks.current.onTogglePreview ? { onTogglePreview: () => callbacks.current.onTogglePreview?.() } : {}),
        });
        handle.current = created;
        setReady(true);
        callbacks.current.onReady?.(created);
      },
      (error: unknown) => { if (!disposed) setFailed(error instanceof Error ? error.message : String(error)); },
    );
    return () => {
      disposed = true;
      created?.dispose();
      handle.current = undefined;
    };
  }, [modelKey, path, handle]);

  useEffect(() => {
    const editor = handle.current;
    if (editor && editor.getText() !== text) editor.setText(text);
  }, [text, reloads, handle]);

  useEffect(() => { handle.current?.setReadOnly(readOnly); }, [readOnly, handle]);

  if (failed) return <div className="fv-state"><EmptyState icon={FileWarning} title="The editor could not load" body={failed} /></div>;
  return <div className="fv-editor-wrap" aria-busy={!ready}>
    {!ready && <EditorSkeleton label="Loading editor…" />}
    <div ref={host} className="ft-editor" data-testid="monaco-host" style={{ visibility: ready ? undefined : 'hidden' }} />
  </div>;
}
