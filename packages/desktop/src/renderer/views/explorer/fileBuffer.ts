import { describeError, filesApi, FilesError, type FileContent, type ReadTarget } from '../../files/api';
import type { FrameApi, Tab, TabRef } from '../../frame/api';
import { scopeStoreFor } from '../scope/scopeStore';
import { clearDraft, getDraft, setDraft, stripDirtyMark, withDirtyMark } from './drafts';
import { parseFileTabId } from './fileTabs';

export type Load =
  | { status: 'loading' }
  | { status: 'error'; message: string; gone: boolean }
  | { status: 'ready'; content: FileContent };

/** What the user is told when the file on disk is not the one the buffer was read from. */
export type Conflict = 'changed' | 'stale';

export interface BufferState {
  load: Load;
  /** What the editor opens with, or a reload put into it: not what was typed since, which is the editor's. */
  text: string;
  /** Counts the reloads, one of which may bring the text there was before the edits. */
  reloads: number;
  dirty: boolean;
  conflict: Conflict | undefined;
  saving: boolean;
  saveError: string | undefined;
}

/** What is on disk now; no `text` where it is not text, no `hash` where there is no file. */
interface OnDisk { text?: string; hash: string | null }

const LOADING: Load = { status: 'loading' };

/**
 * An open file: its text on disk, what was typed and the save that is out. A
 * file in both split panes is one of these with two views, so a save writes
 * what both show and neither can write over the other's words.
 */
export class FileBuffer {
  private state: BufferState = { load: LOADING, text: '', reloads: 0, dirty: false, conflict: undefined, saving: false, saveError: undefined };
  private readonly listeners = new Set<() => void>();
  private readonly editable: boolean;
  private readonly repo: string;
  private readonly path: string;
  private readonly target: ReadTarget;
  /** The tab's title, unmarked. */
  private readonly title: string;
  private views = 0;
  private baseHash: string | null = null;
  /** Undefined where the edits began from a file that is no text now, so no text is the saved one. */
  private savedText: string | undefined;
  /** The buffer as last typed; undefined while it is what was read or saved. */
  private typed: string | undefined;
  /** The save that is out, settled once it is answered and what was typed meanwhile is kept. */
  private outgoing: Promise<void> | undefined;
  /** What a read of the disk is about: a save or a later read makes an answer still on its way an old one. */
  private turn = 0;

  constructor(private readonly api: FrameApi, private readonly tab: Tab) {
    const { repo, path } = parseFileTabId(tab.id);
    const scope = tab.scope ?? { kind: 'checkout' };
    this.repo = repo;
    this.path = path;
    this.editable = scope.kind === 'checkout';
    this.target = { workspace: api.workspace, repo, scope };
    this.title = stripDirtyMark(tab.title);
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  readonly getSnapshot = (): BufferState => this.state;

  /** A view shows the file. The first reads it, with any draft left (drafts.ts); one beside it shows what that one has. */
  readonly attach = (): (() => void) => {
    // A view that goes and comes back at once (React's strict effects do) finds its buffer let go.
    buffersOf(this.api).set(this.tab.key, this);
    if (this.views++ === 0) {
      window.addEventListener('focus', this.look);
      void this.read();
    } else if (this.state.load.status === 'error') this.retry();
    else void this.look();
    return () => {
      if (--this.views > 0) return;
      window.removeEventListener('focus', this.look);
      this.turn++;
      this.set({ load: LOADING, conflict: undefined });
      this.release();
    };
  };

  /** Reads again a file that could not be read. */
  readonly retry = (): void => {
    if (this.state.load.status !== 'error') return;
    this.set({ load: LOADING });
    void this.read();
  };

  readonly type = (text: string): void => {
    this.typed = text;
    const changed = text !== this.savedText;
    if (changed) setDraft(this.tab.key, { text, baseHash: this.baseHash });
    else clearDraft(this.tab.key);
    this.markDirty(changed);
  };

  /** Writes `text`, what the editor holds, against the version it was edited from, or with `overwrite` against what is there now. */
  readonly save = async (text: string, overwrite = false): Promise<void> => {
    if (!this.editable || this.outgoing) return;
    this.turn++;
    this.set({ saving: true });
    this.outgoing = this.send(text, overwrite);
    await this.outgoing;
    this.outgoing = undefined;
    this.set({ saving: false });
    this.release();
  };

  readonly discard = (): void => {
    clearDraft(this.tab.key);
    this.typed = undefined;
    this.markDirty(false);
    this.set({ conflict: undefined, saveError: undefined });
    void this.read();
  };

  private async send(text: string, overwrite: boolean): Promise<void> {
    const { key } = this.tab;
    try {
      const base = overwrite ? (await this.onDisk()).hash : this.baseHash;
      await filesApi.save(this.api.workspace, this.repo, this.path, text, base);
      // The save route answers no hash; read it back so the next save has its base.
      const disk = await this.onDisk();
      // Another program may have written since: its version is not one this text was edited from, so the old base stays and the next save is refused.
      if (disk.text === text) this.baseHash = disk.hash;
      this.savedText = text;
      if (this.typed !== undefined && this.typed !== text) {
        // Typed since the save was sent: still unsaved, and edited from what the save wrote.
        setDraft(key, { text: this.typed, baseHash: this.baseHash });
        this.markDirty(true);
      } else {
        this.typed = undefined;
        clearDraft(key);
        this.markDirty(false);
      }
      this.set({ conflict: undefined, saveError: undefined });
      this.api.announce(`Saved ${this.title}.`);
    } catch (error) {
      if (error instanceof FilesError && error.code === 'stale') this.set({ conflict: 'stale' });
      else { this.api.announce(describeError(error)); this.set({ saveError: describeError(error) }); }
    }
  }

  private async read(): Promise<void> {
    // The answer to a save that is out decides what is on disk and what is a draft.
    while (this.outgoing) await this.outgoing;
    const turn = ++this.turn;
    try {
      const { content, disk } = await this.readWithDraft();
      if (turn !== this.turn) return;
      // Looked up once the disk has answered: what was typed while it did is one.
      const draft = this.editable ? getDraft(this.tab.key) : undefined;
      if (draft) {
        // Typed while a file that is no text any more was read: read again, as text.
        if (content.kind !== 'text') return await this.read();
        this.savedText = disk.text;
        this.typed = draft.text;
        this.baseHash = draft.baseHash;
        this.reload(content, draft.text);
        this.markDirty(true);
        // The edits began from another version of the file than the one on disk now.
        this.set({ conflict: draft.baseHash === disk.hash ? undefined : 'changed' });
        return;
      }
      if (content.kind !== 'text') { this.set({ load: { status: 'ready', content } }); return; }
      this.take(content);
    } catch (error) {
      if (turn !== this.turn) return;
      const gone = error instanceof FilesError && error.code === 'gone';
      if (gone) scopeStoreFor(this.api).fallBack(this.repo, describeError(error));
      this.set({ load: { status: 'error', message: describeError(error), gone } });
    }
  }

  /** The file; with a draft always as text, so words typed are shown whatever became of the file they were typed in. */
  private async readWithDraft(): Promise<{ content: FileContent; disk: OnDisk }> {
    const draft = this.editable ? getDraft(this.tab.key) : undefined;
    if (!draft) {
      const content = await filesApi.content(this.target, this.path);
      return { content, disk: content.kind === 'text' ? content : { hash: null } };
    }
    const disk = await this.onDisk();
    return { content: { kind: 'text', text: draft.text, hash: disk.hash ?? '', size: draft.text.length, ...(disk.link ? { link: disk.link } : {}) }, disk };
  }

  /** The file as a save finds it, also one deleted, over the text read's cap, or no longer text. */
  private async onDisk(): Promise<OnDisk & Pick<FileContent, 'link'>> {
    try {
      const content = await filesApi.content(this.target, this.path);
      if (content.kind === 'text') return content;
      const link = content.link ? { link: content.link } : {};
      const bytes = await filesApi.bytes(this.target, this.path);
      if (bytes.kind !== 'bytes') return { hash: null, ...link };
      return { hash: bytes.hash ?? null, ...link, ...(content.kind === 'too-large' ? { text: new TextDecoder().decode(bytes.data) } : {}) };
    } catch (error) {
      if (error instanceof FilesError && error.code === 'path_not_found' && !error.link) return { hash: null };
      throw error;
    }
  }

  /** The checkout changes under the user's feet; look again when they come back to the window, or open the file once more. */
  private readonly look = async (): Promise<void> => {
    // A save that is out changes the file itself.
    if (!this.editable || this.outgoing || this.state.load.status !== 'ready') return;
    const { turn } = this;
    try {
      const unsaved = (): boolean => this.typed !== undefined && this.typed !== this.savedText;
      if (unsaved()) {
        const disk = await this.onDisk();
        if (turn === this.turn && unsaved() && disk.hash !== this.baseHash) this.set({ conflict: 'changed' });
        return;
      }
      const content = await filesApi.content(this.target, this.path);
      if (turn !== this.turn || content.kind !== 'text' || content.hash === this.baseHash) return;
      if (unsaved()) { this.set({ conflict: 'changed' }); return; }
      // Nothing unsaved: take the disk's version quietly and say so.
      this.take(content);
      this.api.announce(`${this.title} reloaded: it changed on disk.`);
    } catch { /* a file that went away is reported when it is next saved */ }
  };

  /** Shows what is on disk, with nothing unsaved over it. */
  private take(content: Extract<FileContent, { kind: 'text' }>): void {
    // A read that began before this one has an older version of the file.
    this.turn++;
    this.baseHash = content.hash;
    this.savedText = content.text;
    this.typed = undefined;
    clearDraft(this.tab.key);
    this.reload(content, content.text);
    this.markDirty(false);
    this.set({ conflict: undefined });
  }

  private reload(content: FileContent, text: string): void {
    this.set({ load: { status: 'ready', content }, text, reloads: this.state.reloads + 1 });
  }

  private markDirty(dirty: boolean): void {
    // A clean file read is not marked, or a preview tab would be kept.
    if (dirty || this.state.dirty) {
      const ref: TabRef = { kind: this.tab.kind, id: this.tab.id, title: withDirtyMark(this.title, dirty), ...(this.tab.scope ? { scope: this.tab.scope } : {}) };
      this.api.retitleTab(ref);
    }
    if (dirty !== this.state.dirty) this.set({ dirty });
  }

  /** No view and no save out: nothing of the file is kept but its draft. */
  private release(): void {
    const buffers = buffersOf(this.api);
    if (this.views === 0 && !this.outgoing && buffers.get(this.tab.key) === this) buffers.delete(this.tab.key);
  }

  private set(patch: Partial<BufferState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }
}

const windows = new WeakMap<FrameApi, Map<string, FileBuffer>>();

function buffersOf(api: FrameApi): Map<string, FileBuffer> {
  let buffers = windows.get(api);
  if (!buffers) { buffers = new Map(); windows.set(api, buffers); }
  return buffers;
}

/** The tab's file, the same one for each view of it: both panes can draw their first at once. */
export function fileBufferFor(api: FrameApi, tab: Tab): FileBuffer {
  const buffers = buffersOf(api);
  let buffer = buffers.get(tab.key);
  if (!buffer) { buffer = new FileBuffer(api, tab); buffers.set(tab.key, buffer); }
  return buffer;
}
