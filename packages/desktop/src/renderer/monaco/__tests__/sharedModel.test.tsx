import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDiffEditor, createEditor, type EditorHandle, type MonacoApi } from '../index';

let monaco: MonacoApi;
const open: EditorHandle[] = [];
const editor = (text: string, onChange?: (text: string) => void, key = 'file:checkout:a.txt'): EditorHandle => {
  const made = createEditor(monaco, document.createElement('div'), { source: { key, path: 'a.txt', text }, readOnly: false, ...(onChange ? { onChange } : {}) });
  open.push(made);
  return made;
};
const close = (made: EditorHandle): void => { open.splice(open.indexOf(made), 1); made.dispose(); };
/** As a person's typing: an edit of the file's one model, not a replacement of the buffer. */
const typeAtEnd = (text: string): void => {
  const model = monaco.editor.getModels()[0]!;
  const end = model.getFullModelRange().getEndPosition();
  model.applyEdits([{ range: { startLineNumber: end.lineNumber, startColumn: end.column, endLineNumber: end.lineNumber, endColumn: end.column }, text }]);
};

beforeAll(async () => {
  // What the real library asks a browser for as it loads and jsdom has not.
  vi.stubGlobal('ResizeObserver', class { observe(): void {} unobserve(): void {} disconnect(): void {} });
  document.queryCommandSupported ??= () => false;
  // A canvas that draws nothing: a diff's overview paints itself a frame later.
  const canvas = new Proxy({}, { get: () => () => undefined, set: () => true });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(canvas as never);
  monaco = await import('monaco-editor');
}, 60_000);
afterEach(() => { for (const made of open.splice(0)) made.dispose(); });

describe('one file in two editors, with the real library', () => {
  it('shows its text in both, and what is typed in one in the other', () => {
    const left = editor('one');
    const right = editor('one');
    expect([left.getText(), right.getText()]).toEqual(['one', 'one']);
    typeAtEnd(' two');
    expect([left.getText(), right.getText()]).toEqual(['one two', 'one two']);
  });

  it('keeps what was typed when a second editor opens with the text from disk', () => {
    const left = editor('one');
    typeAtEnd(' two');
    const right = editor('one');
    expect([left.getText(), right.getText()]).toEqual(['one two', 'one two']);
  });

  it('says a typed change to both, and a reload to neither', () => {
    const heard = [vi.fn(), vi.fn()];
    const left = editor('one', heard[0]);
    editor('one', heard[1]);
    left.setText('from disk');
    expect(heard.map((each) => each.mock.calls)).toEqual([[], []]);
    typeAtEnd('!');
    expect(heard.map((each) => each.mock.calls)).toEqual([[['from disk!']], [['from disk!']]]);
  });

  it('lives on in the other when one closes, and is freed with the last', () => {
    const left = editor('one');
    const right = editor('one');
    close(left);
    expect(right.getText()).toBe('one');
    expect(monaco.editor.getModels()).toHaveLength(1);
    close(right);
    expect(monaco.editor.getModels()).toHaveLength(0);
    expect(editor('new').getText()).toBe('new');
  });
});

it('shows one diff in both panes, each with texts of its own', () => {
  const source = (side: string, text: string) => ({ key: `diff:a.txt#${side}`, path: 'a.txt', text });
  const diff = () => createDiffEditor(monaco, document.createElement('div'), { original: source('original', 'old'), modified: source('modified', 'new') });
  const [left, right] = [diff(), diff()];
  expect([left.getModifiedText(), right.getModifiedText()]).toEqual(['new', 'new']);
  left.dispose();
  expect(right.getModifiedText()).toBe('new');
  right.dispose();
  expect(monaco.editor.getModels()).toHaveLength(0);
});
