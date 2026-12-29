import { describe, expect, it, vi } from 'vitest';
import { createEditor, type MonacoApi } from '../index';

// Monaco's own values for the chord's parts (monaco-editor's KeyMod and KeyCode enums).
const KeyMod = { CtrlCmd: 2048, Shift: 1024 };
const KeyCode = { KeyS: 49, KeyV: 52 };

/** A Monaco that records the commands an editor binds and nothing else. */
function fakeMonaco(): { monaco: MonacoApi; commands: Map<number, () => void> } {
  const commands = new Map<number, () => void>();
  const model = { getValue: () => '', setValue: vi.fn(), onDidChangeContent: () => ({ dispose: vi.fn() }), dispose: vi.fn() };
  const monaco = {
    KeyMod,
    KeyCode,
    Uri: { from: () => ({}) },
    editor: {
      getModel: () => null,
      createModel: () => model,
      create: () => ({ addAction: ({ keybindings, run }: { keybindings: number[]; run(): void }) => { for (const chord of keybindings) commands.set(chord, run); return { dispose: vi.fn() }; }, dispose: vi.fn(), updateOptions: vi.fn() }),
    },
  } as unknown as MonacoApi;
  return { monaco, commands };
}

describe('the editor\'s own chords', () => {
  it('binds Mod+Shift+V to the preview toggle beside Save, when the file has one', () => {
    const { monaco, commands } = fakeMonaco();
    const onTogglePreview = vi.fn();
    const onSave = vi.fn();
    createEditor(monaco, {} as HTMLElement, { source: { key: 'k', path: 'a.md', text: '' }, readOnly: false, onSave, onTogglePreview });
    commands.get(2048 | 1024 | 52)?.();
    expect(onTogglePreview).toHaveBeenCalledOnce();
    commands.get(2048 | 49)?.();
    expect(onSave).toHaveBeenCalledOnce();
  });

  it('leaves Mod+Shift+V to Monaco and the page in a file with no preview toggle', () => {
    const { monaco, commands } = fakeMonaco();
    createEditor(monaco, {} as HTMLElement, { source: { key: 'k', path: 'a.ts', text: '' }, readOnly: false });
    expect([...commands.keys()]).toEqual([2048 | 49]);
  });
});
