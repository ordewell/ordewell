import type * as Monaco from 'monaco-editor';
import { buildTheme, EDITOR_FONT, EDITOR_FONT_SIZE, EDITOR_LINE_HEIGHT, THEME_NAME } from './theme';

/**
 * Monaco, set up once for the app: its workers, its themes and its font. The
 * Explorer's file tab uses it today, and the Changes and Git slices draw their
 * diffs with `createDiffEditor` from here rather than setting Monaco up again.
 *
 * Monaco is a large module, so it loads on the first editor, not at start-up.
 */

export type MonacoApi = typeof Monaco;

let loading: Promise<MonacoApi> | undefined;

/**
 * Monaco's workers are bundled files of the app, so `script-src 'self'` serves
 * them (shared/csp.ts). The specifiers are written for Monaco's `exports` map,
 * which serves `monaco-editor/<path>.js` from `esm/vs/<path>.js`; the
 * `esm/vs/...` path the docs show does not resolve under it.
 */
async function installWorkers(): Promise<void> {
  const [editor, json, css, html, ts] = await Promise.all([
    import('monaco-editor/editor/editor.worker.js?worker'),
    import('monaco-editor/language/json/json.worker.js?worker'),
    import('monaco-editor/language/css/css.worker.js?worker'),
    import('monaco-editor/language/html/html.worker.js?worker'),
    import('monaco-editor/language/typescript/ts.worker.js?worker'),
  ]);
  (self as unknown as { MonacoEnvironment: Monaco.Environment }).MonacoEnvironment = {
    getWorker(_id: string, label: string): Worker {
      switch (label) {
        case 'json': return new json.default();
        case 'css': case 'scss': case 'less': return new css.default();
        case 'html': case 'handlebars': case 'razor': return new html.default();
        case 'typescript': case 'javascript': return new ts.default();
        default: return new editor.default();
      }
    },
  };
}

function readToken(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name);
}

/** (Re)defines the one theme from the live tokens; Monaco restyles open editors on `setTheme`. */
export function applyTheme(monaco: MonacoApi): void {
  const dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  monaco.editor.defineTheme(THEME_NAME, buildTheme(readToken, dark));
  monaco.editor.setTheme(THEME_NAME);
}

export function loadMonaco(): Promise<MonacoApi> {
  loading ??= (async () => {
    await installWorkers();
    const monaco = await import('monaco-editor');
    applyTheme(monaco);
    // Main sets nativeTheme.themeSource from the theme preference, so this media query is the effective scheme, not only the OS's.
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => applyTheme(monaco));
    return monaco;
  })();
  // A failed load is tried again on the next editor rather than cached.
  loading.catch(() => { loading = undefined; });
  return loading;
}

const BASE_OPTIONS: Monaco.editor.IEditorConstructionOptions & Monaco.editor.IDiffEditorConstructionOptions = {
  fontFamily: EDITOR_FONT,
  fontSize: EDITOR_FONT_SIZE,
  lineHeight: EDITOR_LINE_HEIGHT,
  fontLigatures: false,
  automaticLayout: true,
  minimap: { enabled: false },
  scrollBeyondLastLine: false,
  renderWhitespace: 'selection',
  smoothScrolling: false,
  padding: { top: 8, bottom: 8 },
  // The OS's reduced-motion setting, honoured by the editor's own animations.
  cursorSmoothCaretAnimation: 'off',
};

export interface ModelSource {
  /**
   * Names the file: two editors of one key are two views of one buffer, as a
   * file in both split panes is, so one file in two scopes needs two.
   */
  key: string;
  /** The path whose extension picks the language. */
  path: string;
  text: string;
}

let modelCount = 0;

/** Each model gets a name of its own: Monaco has one model per URI, and the same diff can be in both split panes. */
function createModel(monaco: MonacoApi, source: ModelSource): Monaco.editor.ITextModel {
  const uri = monaco.Uri.from({ scheme: 'ordewell', authority: encodeURIComponent(`${source.key}#${++modelCount}`), path: `/${source.path}` });
  return monaco.editor.createModel(source.text, undefined, uri);
}

/** A file's one buffer, for as long as an editor shows it. */
interface SharedModel {
  model: Monaco.editor.ITextModel;
  editors: number;
  /** A reload is being written into it, which is no edit in any of its editors. */
  applying: boolean;
}

const shared = new Map<string, SharedModel>();

/** The buffer the file's other editor has, whose text may be ahead of the disk's, or a new one with `source.text`. */
function joinModel(monaco: MonacoApi, source: ModelSource): SharedModel {
  let file = shared.get(source.key);
  if (!file) {
    file = { model: createModel(monaco, source), editors: 0, applying: false };
    shared.set(source.key, file);
  }
  file.editors++;
  return file;
}

function leaveModel(source: ModelSource, file: SharedModel): void {
  if (--file.editors > 0) return;
  shared.delete(source.key);
  file.model.dispose();
}

export interface EditorOptions {
  source: ModelSource;
  readOnly: boolean;
  /** Cmd/Ctrl+S inside the editor. */
  onSave?(): void;
  /** An edit of the buffer, from this editor or the file's other one. */
  onChange?(text: string): void;
  /**
   * Cmd/Ctrl+Shift+V inside the editor, for a file with a source/preview
   * toggle: Monaco has the keyboard there, so the frame's binding never sees
   * the chord. Without it the chord is left to Monaco and the page.
   */
  onTogglePreview?(): void;
}

export interface EditorHandle {
  getText(): string;
  /** Replaces the buffer, in the file's other editor too, as after a reload; fires no change. */
  setText(text: string): void;
  setReadOnly(readOnly: boolean): void;
  revealLine(line: number): void;
  /** The line the cursor is on. */
  line(): number;
  focus(): void;
  dispose(): void;
}

/** One file in Monaco. Read-only in a scope that has no files on disk, an editor in the checkout. */
export function createEditor(monaco: MonacoApi, host: HTMLElement, options: EditorOptions): EditorHandle {
  const file = joinModel(monaco, options.source);
  const { model } = file;
  const editor = monaco.editor.create(host, { ...BASE_OPTIONS, model, readOnly: options.readOnly, domReadOnly: options.readOnly });
  const subscription = model.onDidChangeContent(() => { if (!file.applying) options.onChange?.(model.getValue()); });
  // Actions, not `addCommand`: Monaco gives a command's keys to the editor made last, whichever is typed in, and keeps them after it closes.
  const { onTogglePreview } = options;
  const actions = [editor.addAction({ id: 'ordewell.save', label: 'Save', keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS], run: () => { options.onSave?.(); } })];
  if (onTogglePreview) actions.push(editor.addAction({ id: 'ordewell.togglePreview', label: 'Toggle Preview', keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyV], run: () => { onTogglePreview(); } }));
  return {
    getText: () => model.getValue(),
    setText: (text) => { file.applying = true; try { model.setValue(text); } finally { file.applying = false; } },
    setReadOnly: (readOnly) => { editor.updateOptions({ readOnly, domReadOnly: readOnly }); },
    revealLine: (line) => { editor.revealLineInCenter(line); editor.setPosition({ lineNumber: line, column: 1 }); },
    line: () => editor.getPosition()?.lineNumber ?? 1,
    focus: () => { editor.focus(); },
    dispose: () => { subscription.dispose(); for (const action of actions) action.dispose(); editor.dispose(); leaveModel(options.source, file); },
  };
}

export type DiffSide = 'original' | 'modified';

/** The lines the cursor or a selection covers on one side of a diff, 1-based and inclusive. */
export interface DiffLines {
  side: DiffSide;
  startLine: number;
  endLine: number;
  /** Those lines' text, whole. */
  text: string;
}

export interface DiffEditorOptions {
  original: ModelSource;
  modified: ModelSource;
  /** False shows the two sides in one column. */
  sideBySide?: boolean;
  /** The modified side is editable, as in the checkout; the Changes slice decides. */
  editable?: boolean;
  onChange?(text: string): void;
  /** The lines the user is on, as they move: what a line comment quotes. */
  onLines?(lines: DiffLines): void;
}

/** A block of the page's own drawn between two lines of one side, as a comment widget is. */
export interface DiffZone {
  remove(): void;
}

export interface DiffEditorHandle {
  getModifiedText(): string;
  setSideBySide(sideBySide: boolean): void;
  /** Moves to the next or previous change, wrapping as Monaco's F7 does. */
  goToChange(direction: 'next' | 'previous'): void;
  /**
   * Shows `node` below `afterLine` of `side`, the lines below moving down to
   * make room; its height follows the node's own as it changes.
   */
  addZone(side: DiffSide, afterLine: number, node: HTMLElement): DiffZone;
  focus(): void;
  dispose(): void;
}

function linesOf(side: DiffSide, editor: Monaco.editor.ICodeEditor): DiffLines | undefined {
  const model = editor.getModel();
  const selection = editor.getSelection();
  if (!model || !selection) return undefined;
  // A selection that ends at column 1 of a line took none of it, as an editor's own line commands read it.
  const endLine = selection.endLineNumber > selection.startLineNumber && selection.endColumn === 1 ? selection.endLineNumber - 1 : selection.endLineNumber;
  const lines: string[] = [];
  for (let line = selection.startLineNumber; line <= endLine; line++) lines.push(model.getLineContent(line));
  return { side, startLine: selection.startLineNumber, endLine, text: lines.join('\n') };
}

/**
 * A view zone reserves the room and an overlay widget holds the node, as
 * Monaco's own peek view does: the editor treats a click inside a view zone as
 * a click on its text, so a text box there could not keep the focus.
 */
function zoneIn(editor: Monaco.editor.ICodeEditor, afterLine: number, node: HTMLElement, id: string): DiffZone {
  const spacer = document.createElement('div');
  node.style.position = 'absolute';
  node.style.zIndex = '5';
  const place = (): void => {
    const layout = editor.getLayoutInfo();
    node.style.left = `${layout.contentLeft}px`;
    node.style.width = `${Math.max(0, layout.contentWidth - layout.verticalScrollbarWidth)}px`;
  };
  const widget: Monaco.editor.IOverlayWidget = { getId: () => id, getDomNode: () => node, getPosition: () => null };
  editor.addOverlayWidget(widget);
  place();
  let zoneId = '';
  const zone: Monaco.editor.IViewZone = {
    afterLineNumber: afterLine,
    heightInPx: Math.max(node.offsetHeight, 24),
    domNode: spacer,
    onDomNodeTop: (top) => {
      node.style.top = `${top}px`;
      node.style.visibility = top + node.offsetHeight < 0 || top > editor.getLayoutInfo().height ? 'hidden' : 'visible';
    },
  };
  editor.changeViewZones((accessor) => { zoneId = accessor.addZone(zone); });
  const resized = new ResizeObserver(() => {
    const height = Math.max(node.offsetHeight, 24);
    if (height === zone.heightInPx) return;
    zone.heightInPx = height;
    editor.changeViewZones((accessor) => { accessor.layoutZone(zoneId); });
  });
  resized.observe(node);
  const laidOut = editor.onDidLayoutChange(place);
  return {
    remove: () => {
      resized.disconnect();
      laidOut.dispose();
      editor.changeViewZones((accessor) => { accessor.removeZone(zoneId); });
      editor.removeOverlayWidget(widget);
    },
  };
}

let zoneCount = 0;

/** A diff of two texts, for the Changes and Git slices. */
export function createDiffEditor(monaco: MonacoApi, host: HTMLElement, options: DiffEditorOptions): DiffEditorHandle {
  const original = createModel(monaco, options.original);
  const modified = createModel(monaco, options.modified);
  const editor = monaco.editor.createDiffEditor(host, {
    ...BASE_OPTIONS,
    readOnly: !options.editable,
    originalEditable: false,
    renderSideBySide: options.sideBySide ?? true,
    // The layout toggle is the truth: Monaco folding to inline on its own would leave "Side by side" pressed and comments placed for two columns.
    useInlineViewWhenSpaceIsLimited: false,
  });
  editor.setModel({ original, modified });
  const sides = { original: editor.getOriginalEditor(), modified: editor.getModifiedEditor() };
  const subscriptions = [
    modified.onDidChangeContent(() => { options.onChange?.(modified.getValue()); }),
    ...(['original', 'modified'] as const).map((side) => sides[side].onDidChangeCursorSelection(() => {
      const lines = linesOf(side, sides[side]);
      if (lines) options.onLines?.(lines);
    })),
  ];
  const zones = new Set<DiffZone>();
  return {
    getModifiedText: () => modified.getValue(),
    setSideBySide: (sideBySide) => { editor.updateOptions({ renderSideBySide: sideBySide }); },
    goToChange: (direction) => { editor.goToDiff(direction); },
    addZone: (side, afterLine, node) => {
      const zone = zoneIn(sides[side], afterLine, node, `ordewell.zone.${++zoneCount}`);
      const tracked: DiffZone = { remove: () => { if (zones.delete(tracked)) zone.remove(); } };
      zones.add(tracked);
      return tracked;
    },
    focus: () => { sides.modified.focus(); },
    dispose: () => {
      for (const zone of [...zones]) zone.remove();
      for (const subscription of subscriptions) subscription.dispose();
      editor.dispose(); original.dispose(); modified.dispose();
    },
  };
}
