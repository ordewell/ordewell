import { vi } from 'vitest';
import type { DiffEditorHandle, DiffEditorOptions, EditorHandle } from '../monaco';

export interface FakeEditor extends EditorHandle {
  readOnly: boolean;
  /** What the user typing would do. */
  type(text: string): void;
  save(): void;
  /** Mod+Shift+V inside the editor; absent where the file has no preview toggle. */
  togglePreview?(): void;
}

export const editors: FakeEditor[] = [];

/** A file's one text and its editors, as the real module shares a buffer between the editors of one key. */
interface FakeBuffer { text: string; views: Set<{ draw(): void; onChange?(text: string): void }> }
const buffers = new Map<string, FakeBuffer>();

export interface FakeDiffEditor extends DiffEditorHandle {
  options: DiffEditorOptions;
  host: HTMLElement;
  sideBySide: boolean;
}

export const diffEditors: FakeDiffEditor[] = [];

/**
 * Monaco does not run in jsdom (no layout, and its workers come from Vite), so
 * a test swaps `../monaco` for this: an editor that is a string and two callbacks.
 */
export function fakeMonacoModule(): {
  loadMonaco: () => Promise<object>;
  createEditor: (...args: unknown[]) => EditorHandle;
  createDiffEditor: (...args: unknown[]) => DiffEditorHandle;
} {
  return {
    loadMonaco: async () => ({}),
    // A diff is its two texts written into the host; a zone is its node appended there, so a test finds it by role.
    createDiffEditor: vi.fn((_monaco: unknown, host: unknown, options: unknown) => {
      const element = host as HTMLElement;
      const opts = options as DiffEditorOptions;
      const text = document.createElement('pre');
      text.textContent = `${opts.original.text}\n${opts.modified.text}`;
      element.append(text);
      const editor: FakeDiffEditor = {
        options: opts,
        host: element,
        sideBySide: opts.sideBySide ?? true,
        getModifiedText: () => opts.modified.text,
        setSideBySide: vi.fn((next: boolean) => { editor.sideBySide = next; }),
        goToChange: vi.fn(),
        addZone: (_side, _afterLine, node) => { element.append(node); return { remove: () => node.remove() }; },
        focus: vi.fn(),
        dispose: () => { text.remove(); const at = diffEditors.indexOf(editor); if (at >= 0) diffEditors.splice(at, 1); },
      };
      diffEditors.push(editor);
      return editor;
    }),
    createEditor: vi.fn((_monaco: unknown, host: unknown, options: unknown) => {
      const { source, readOnly, onChange, onSave, onTogglePreview } = options as {
        source: { key: string; text: string }; readOnly: boolean; onChange?(t: string): void; onSave?(): void; onTogglePreview?(): void;
      };
      // A test that empties `editors` has closed them all.
      if (editors.length === 0) buffers.clear();
      const buffer = buffers.get(source.key) ?? { text: source.text, views: new Set() };
      buffers.set(source.key, buffer);
      const view = { draw: () => { (host as HTMLElement).textContent = buffer.text; }, ...(onChange ? { onChange } : {}) };
      buffer.views.add(view);
      const write = (next: string): void => { buffer.text = next; for (const each of buffer.views) each.draw(); };
      let line = 1;
      const editor: FakeEditor = {
        readOnly,
        getText: () => buffer.text,
        setText: write,
        setReadOnly: (next) => { editor.readOnly = next; },
        revealLine: vi.fn((next: number) => { line = next; }),
        line: () => line,
        focus: vi.fn(),
        dispose: () => {
          const at = editors.indexOf(editor);
          if (at >= 0) editors.splice(at, 1);
          buffer.views.delete(view);
          if (buffer.views.size === 0) buffers.delete(source.key);
        },
        type: (next) => { write(next); for (const each of [...buffer.views]) each.onChange?.(next); },
        save: () => onSave?.(),
        ...(onTogglePreview ? { togglePreview: onTogglePreview } : {}),
      };
      view.draw();
      editors.push(editor);
      return editor;
    }),
  };
}
