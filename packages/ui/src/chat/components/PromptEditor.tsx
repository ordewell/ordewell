import React, { useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Task } from '@ordewell/core';
import { useBoxWords } from '../boxWords';
import { PlanRevisionContext } from '../planRevision';

/**
 * A card's edit of its task's prompt. `text` is null while no editor is open.
 * A save that did not get through comes back `unsaved`: it opens without the
 * focus, is saved only when asked, and outlives the card that drew it.
 */
export function usePromptEditor(task: Pick<Task, 'id' | 'prompt'>, canEdit: boolean, onPromptChange?: (taskId: string, prompt: string, revision?: string) => void) {
  const planRevision = useContext(PlanRevisionContext);
  const words = useBoxWords();
  const key = `prompt:${task.id}` as const;
  const unsaved = useSyncExternalStore(words.subscribe, () => words.read(key));
  const [own, setOwn] = useState<string | null>(null);
  const openedOn = useRef<{ revision: string | undefined; prompt: string }>({ revision: undefined, prompt: '' });

  // A draft is not the plan's: once execution reaches the task, drop it rather
  // than bring it back if the task returns to pending.
  useEffect(() => { if (!canEdit) setOwn(null); }, [canEdit]);

  // It comes back only to an empty box: an editor left as it was opened makes way, a changed one is newer.
  useEffect(() => {
    if (unsaved === undefined || own === null) return;
    if (own === openedOn.current.prompt) setOwn(null);
    else words.write(key, undefined);
  }, [unsaved]);

  const text = unsaved ?? own;

  const close = () => {
    setOwn(null);
    words.write(key, undefined);
  };

  const save = () => {
    if (text === null) return;
    const opened = openedOn.current;
    if (unsaved !== undefined) {
      if (!canEdit) return;
      // Asked for again, so sent whatever the card shows: its own echo of the lost save may still be there.
      onPromptChange?.(task.id, text, ...(planRevision === undefined ? [] : [planRevision] as const));
    } else if (text !== task.prompt && text !== opened.prompt) {
      // An editor left as it opened writes nothing, however the task changed under it.
      onPromptChange?.(task.id, text, ...(opened.revision === undefined ? [] : [opened.revision] as const));
    }
    close();
  };

  return {
    text,
    unsaved: unsaved !== undefined,
    canEdit,
    open: () => {
      openedOn.current = { revision: planRevision, prompt: task.prompt ?? '' };
      setOwn(task.prompt ?? '');
    },
    change: (next: string) => { if (unsaved === undefined) setOwn(next); else words.write(key, next); },
    save,
    close,
    blur: () => { if (unsaved === undefined) save(); },
    keyDown: (e: React.KeyboardEvent) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) save();
      if (e.key === 'Escape') {
        e.preventDefault();
        close();
      }
    },
  };
}

export function PromptEditor({ editor, text, maxRows }: { editor: ReturnType<typeof usePromptEditor>; text: string; maxRows: number }) {
  const { unsaved, canEdit } = editor;
  return (
    <div className="task-prompt-edit-wrapper">
      {unsaved && (
        <span className="task-prompt-edit-unsaved" role="status">
          {canEdit ? 'Not confirmed as saved. Save to send it again.' : 'Not confirmed as saved, and this prompt can no longer be changed. Your words are kept here.'}
        </span>
      )}
      <textarea className="task-prompt-textarea" value={text} onChange={(e) => editor.change(e.target.value)}
        onBlur={editor.blur} onKeyDown={editor.keyDown} onClick={(e) => e.stopPropagation()}
        rows={Math.min(text.split('\n').length, maxRows)} autoFocus={!unsaved} />
      <div className="task-prompt-edit-actions">
        {canEdit && <span className="task-prompt-edit-hint">Ctrl+Enter to save &middot; Esc to {unsaved ? 'discard' : 'cancel'}</span>}
        {unsaved && <button type="button" className="task-prompt-discard-btn" onClick={(e) => { e.stopPropagation(); editor.close(); }}>Discard</button>}
        {canEdit && <button type="button" className="task-prompt-save-btn" onMouseDown={(e) => { e.preventDefault(); editor.save(); }}>Save</button>}
      </div>
    </div>
  );
}
