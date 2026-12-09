import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { FileQuestion, FileText, FileWarning, FileX, FolderOpen, Save, SquareArrowOutUpRight } from 'lucide-react';
import { Badge, Button, EmptyState, IconButton } from '@ordewell/ui/design';
import { describeError, filesApi, FilesError, type FileContent, type ReadTarget } from '../../files/api';
import type { FrameApi, Tab, Unregister, ViewScope } from '../../frame/api';
import type { EditorHandle } from '../../monaco';
import { daemonHost } from '../../session/DaemonHost';
import { scopeName } from '../scope/scopeStore';
import { useScope } from '../scope/useScope';
import { clearDraft, getDraft, setDraft, stripDirtyMark, withDirtyMark } from './drafts';
import { EditorPane } from './EditorPane';
import { Banner, EditorSkeleton, FileHeader, formatSize, ScopeBadge } from './fileView';
import { onLineRequest, openFile, parseFileTabId, takeLine } from './fileTabs';
import { hasPreviewToggle, previewFor } from './preview/registry';
import { PreviewSkeleton, PreviewTooLarge, ViewerHost, ViewToggle } from './preview/shell';
import { onPreviewToggle, requestPreviewToggle, setViewOf, viewOf } from './preview/toggle';
import type { PreviewEntry, PreviewFile, PreviewView } from './preview/types';
import { editorLabel, revealLabel } from './shellLabels';
import './explorer.css';

const CHECKOUT: ViewScope = { kind: 'checkout' };

type Load =
  | { status: 'loading' }
  | { status: 'error'; message: string; gone: boolean }
  | { status: 'ready'; content: FileContent };

/** What the user is told when the file on disk is not the one the buffer was read from. */
type Conflict = 'changed' | 'stale';

interface SourceTabProps {
  api: FrameApi;
  tab: Tab;
  /** The source/preview toggle, for a file that has one; Mod+Shift+V inside Monaco flips it too. */
  toggle?: { node: ReactNode; flip(): void };
}

/** A file in Monaco, or the notice for one it cannot open: the tab as it was before previews. */
function SourceTab({ api, tab, toggle }: SourceTabProps): JSX.Element {
  const { repo, path } = parseFileTabId(tab.id);
  const scope = tab.scope ?? CHECKOUT;
  const editable = scope.kind === 'checkout';
  // Reveal acts on this machine, where a remote window's file is not (ADR-0084 M10).
  const local = api.host === undefined;
  const openLabel = editorLabel(api);
  const { store, state } = useScope(api);
  const target: ReadTarget = { workspace: api.workspace, repo, scope };
  const targetRef = useRef(target);
  targetRef.current = target;

  const [load, setLoad] = useState<Load>({ status: 'loading' });
  // What the editor shows, which is the file's text on disk until the user types.
  const [text, setText] = useState('');
  const [dirty, setDirty] = useState(false);
  const [conflict, setConflict] = useState<Conflict>();
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const editor = useRef<EditorHandle>();
  const baseHash = useRef<string | null>(null);
  const savedText = useRef('');
  // The buffer as last typed: the editor is already gone when the tab's own cleanup runs.
  const typed = useRef<string>();
  const baseTitle = stripDirtyMark(tab.title);

  const retitle = useCallback((marked: boolean): void => {
    api.openTab({ kind: tab.kind, id: tab.id, title: withDirtyMark(baseTitle, marked), ...(tab.scope ? { scope: tab.scope } : {}) }, { preview: false });
  }, [api, tab.kind, tab.id, tab.scope, baseTitle]);

  const dirtyNow = useRef(false);
  const markDirty = useCallback((now: boolean): void => {
    if (dirtyNow.current === now) return;
    dirtyNow.current = now;
    setDirty(now);
    retitle(now);
  }, [retitle]);

  /** Reads the file, and with it any draft left by a tab that was looked away from (drafts.ts). */
  const read = useCallback(async (): Promise<void> => {
    try {
      const content = await filesApi.content(targetRef.current, path);
      if (content.kind !== 'text') { setLoad({ status: 'ready', content }); return; }
      const draft = editable ? getDraft(tab.key) : undefined;
      if (draft) {
        savedText.current = content.text;
        typed.current = draft.text;
        baseHash.current = draft.baseHash;
        setText(draft.text);
        dirtyNow.current = true;
        setDirty(true);
        // The edits began from another version of the file than the one on disk now.
        if (draft.baseHash !== content.hash) setConflict('changed');
        setLoad({ status: 'ready', content });
        return;
      }
      baseHash.current = content.hash;
      savedText.current = content.text;
      typed.current = undefined;
      setText(content.text);
      // `text` may not change (a revert to what was loaded), so the editor is told directly.
      editor.current?.setText(content.text);
      dirtyNow.current = false;
      setDirty(false);
      setConflict(undefined);
      setLoad({ status: 'ready', content });
    } catch (error) {
      const gone = error instanceof FilesError && error.code === 'gone';
      if (gone) store.fallBack(repo, describeError(error));
      setLoad({ status: 'error', message: describeError(error), gone });
    }
  }, [editable, path, repo, store, tab.key]);

  useEffect(() => {
    setLoad({ status: 'loading' });
    void read();
    // A tab is one file in one scope; a change of either is a different tab.
  }, [read]);

  // The checkout changes under the user's feet; look again when they come back to the window.
  useEffect(() => {
    if (!editable) return;
    const onFocus = (): void => {
      void (async () => {
        try {
          const content = await filesApi.content(targetRef.current, path);
          if (content.kind !== 'text' || content.hash === baseHash.current) return;
          if ((typed.current ?? savedText.current) !== savedText.current) { setConflict('changed'); return; }
          // Nothing unsaved: take the disk's version quietly and say so.
          baseHash.current = content.hash;
          savedText.current = content.text;
          setText(content.text);
          setLoad({ status: 'ready', content });
          api.announce(`${baseTitle} reloaded: it changed on disk.`);
        } catch { /* a file that went away is reported when it is next saved */ }
      })();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [editable, path, api, baseTitle]);

  // A draft outlives the tab being looked away from (drafts.ts).
  useEffect(() => () => {
    if (typed.current !== undefined && typed.current !== savedText.current) setDraft(tab.key, { text: typed.current, baseHash: baseHash.current });
  }, [tab.key]);

  useEffect(() => {
    const show = (key: string): void => {
      // Monaco loads after the file does; a line asked for before the editor exists stays pending for onReady.
      if (key !== tab.key || !editor.current) return;
      const line = takeLine(key);
      if (line !== undefined) editor.current?.revealLine(line);
    };
    show(tab.key);
    return onLineRequest(show);
  }, [tab.key, load.status]);

  const onChange = (value: string): void => {
    typed.current = value;
    const changed = value !== savedText.current;
    markDirty(changed);
    if (changed) setDraft(tab.key, { text: value, baseHash: baseHash.current });
    else clearDraft(tab.key);
  };

  const save = async (overwrite = false): Promise<void> => {
    const current = editor.current;
    if (!editable || !current || saving) return;
    const next = current.getText();
    setSaving(true);
    try {
      let hash = baseHash.current;
      if (overwrite) {
        // The user chose to replace what is on disk: save against what is there now.
        const onDisk = await filesApi.content(targetRef.current, path);
        hash = onDisk.kind === 'text' ? onDisk.hash : null;
      }
      await filesApi.save(api.workspace, repo, path, next, hash);
      // The save route answers no hash; read it back so the next save has its base.
      const content = await filesApi.content(targetRef.current, path);
      if (content.kind === 'text') baseHash.current = content.hash;
      savedText.current = next;
      typed.current = undefined;
      clearDraft(tab.key);
      setConflict(undefined);
      setSaveError(undefined);
      markDirty(false);
      api.announce(`Saved ${baseTitle}.`);
    } catch (error) {
      if (error instanceof FilesError && error.code === 'stale') setConflict('stale');
      else { api.announce(describeError(error)); setSaveError(describeError(error)); }
    } finally {
      setSaving(false);
    }
  };

  const discardEdits = (): void => {
    clearDraft(tab.key);
    typed.current = undefined;
    setConflict(undefined);
    markDirty(false);
    setSaveError(undefined);
    void read();
  };

  const shell = async (action: 'reveal' | 'openInEditor'): Promise<void> => {
    const result = await window.ordewell.shell[action]({ repo, path });
    if (!result.ok) api.announce(result.message ?? 'That did not work.');
  };

  const openTask = async (): Promise<void> => {
    if (scope.kind !== 'task') return;
    // A task tab shows the open session's plan (design.md, Tabs): a task of another session switches to it first.
    const host = daemonHost(api.workspace);
    if (host.sessionId !== scope.sessionId) await host.open(scope.sessionId);
    if (host.sessionId !== scope.sessionId) return;
    api.openTab({ kind: 'task', id: scope.taskId, title: scopeName(scope, state.session), scope });
  };
  const checkout = (): void => openFile(api, repo, path, CHECKOUT, { preview: false });
  const label = `${repo === '.' ? '' : `${repo}/`}${path}`;
  const scopeLabel = scopeName(scope, state.session);

  if (load.status === 'loading') {
    return (
      <div className="ft">
        <FileHeader label={`${baseTitle}`} path={label} scope={<ScopeBadge name={scopeLabel} readOnly={!editable} />} />
        <EditorSkeleton label={`Loading ${baseTitle}`} />
      </div>
    );
  }
  if (load.status === 'error') {
    return (
      <div className="ft">
        <FileHeader label={`${baseTitle}`} path={label} scope={<ScopeBadge name={scopeLabel} readOnly={!editable} />} />
        <div className="fv-state">
          <EmptyState
            icon={load.gone ? FileX : FileWarning}
            title={load.gone ? 'This file is gone' : 'The file could not be read'}
            body={<span role="alert">{load.message}</span>}
            action={!editable ? <Button size="sm" onClick={checkout}>Open Your checkout</Button> : undefined}
          />
        </div>
      </div>
    );
  }

  const { content } = load;
  const canEdit = editable && content.kind === 'text';
  return (
    <div className="ft">
      <FileHeader
        label={`${baseTitle}`}
        path={label}
        scope={<ScopeBadge name={scopeLabel} readOnly={!editable} />}
        meta={(
          <>
            {scope.kind === 'task' && <Button variant="ghost" size="sm" title="Open the task" onClick={() => void openTask()}>{scopeLabel}</Button>}
            {dirty && <Badge tone="accent" role="status">Unsaved changes</Badge>}
          </>
        )}
        actions={(
          <>
            {toggle?.node}
            {canEdit && dirty && <Button size="sm" onClick={discardEdits}>Revert</Button>}
            {canEdit && <Button variant="primary" size="sm" icon={Save} disabled={!dirty || saving} onClick={() => void save()}>Save</Button>}
            {editable && openLabel && <IconButton icon={SquareArrowOutUpRight} label={openLabel} onClick={() => void shell('openInEditor')} />}
            {editable && local && <IconButton icon={FolderOpen} label={revealLabel(api.platform)} onClick={() => void shell('reveal')} />}
          </>
        )}
      />
      {!editable && (
        <Banner actions={<Button size="sm" onClick={checkout}>Open Your checkout</Button>}>
          Read-only: this is {scopeLabel}.
        </Banner>
      )}
      {conflict && (
        <Banner
          tone="attention"
          role="alert"
          actions={(
            <>
              <Button size="sm" onClick={discardEdits}>Reload from disk</Button>
              <Button size="sm" variant="danger" onClick={() => void save(true)}>Overwrite the file</Button>
            </>
          )}
        >
          {conflict === 'stale'
            ? `${baseTitle} changed on disk since you opened it, so it was not saved.`
            : `${baseTitle} changed on disk while you have unsaved changes.`}
        </Banner>
      )}
      {saveError && !conflict && <Banner tone="attention" role="alert">{saveError}</Banner>}
      {content.kind === 'text' ? (
        <EditorPane
          modelKey={tab.key}
          path={path}
          text={text}
          readOnly={!editable}
          handle={editor}
          onChange={onChange}
          onSave={() => void save()}
          {...(toggle ? { onTogglePreview: toggle.flip } : {})}
          onReady={() => { const line = takeLine(tab.key); if (line !== undefined) editor.current?.revealLine(line); }}
        />
      ) : (
        <FileNotice content={content} action={editable && openLabel ? <Button size="sm" icon={SquareArrowOutUpRight} onClick={() => void shell('openInEditor')}>{openLabel}</Button> : undefined} />
      )}
    </div>
  );
}

/** Why a file is not shown: binary, or over the cap of what the tab reads. */
function FileNotice({ content, action }: { content: Exclude<FileContent, { kind: 'text' }>; action?: ReactNode }): JSX.Element {
  return (
    <div className="fv-state">
      <EmptyState
        icon={content.kind === 'binary' ? FileQuestion : FileWarning}
        title={content.kind === 'binary' ? 'This is a binary file' : 'This file is too large to show'}
        body={content.kind === 'binary'
          ? `This is a binary file (${formatSize(content.size)}), so it is not shown.`
          : `This file is ${formatSize(content.size)}, over the ${formatSize(content.limit)} the viewer opens.`}
        action={action}
      />
    </div>
  );
}

/**
 * What a stub viewer draws (preview/types.ts, `fallback`): the file as the
 * tab showed it before it had a preview, read-only, under the preview's header.
 */
function SourceFallback({ target, path, tabKey }: { target: ReadTarget; path: string; tabKey: string }): JSX.Element {
  const [content, setContent] = useState<FileContent | { kind: 'failed'; message: string }>();
  const handle = useRef<EditorHandle>();
  const targetRef = useRef(target);
  targetRef.current = target;
  useEffect(() => {
    let live = true;
    filesApi.content(targetRef.current, path).then(
      (read) => { if (live) setContent(read); },
      (error: unknown) => { if (live) setContent({ kind: 'failed', message: describeError(error) }); },
    );
    return () => { live = false; };
  }, [path]);
  if (content === undefined) return <EditorSkeleton label="Loading…" />;
  if (content.kind === 'failed') return <div className="fv-state"><EmptyState icon={FileWarning} title="The file could not be read" body={<span role="alert">{content.message}</span>} /></div>;
  if (content.kind !== 'text') return <FileNotice content={content} />;
  return <EditorPane modelKey={`${tabKey}:fallback`} path={path} text={content.text} readOnly handle={handle} />;
}

type PreviewLoad =
  | { status: 'loading' }
  | { status: 'error'; message: string; gone: boolean }
  | { status: 'too-large'; size: number; limit: number }
  /** The daemon sent no preview's worth: older than bytes reads, or a text kind that is not text. The tab shows the source. */
  | { status: 'source' }
  | { status: 'ready'; file: PreviewFile };

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Whether a fresh read shows what the tab already shows: then the viewer keeps its file. */
function sameLoad(now: PreviewLoad, next: PreviewLoad): boolean {
  if (now.status === 'ready' && next.status === 'ready') {
    const [a, b] = [now.file, next.file];
    if (a.kind === 'text' && b.kind === 'text') return a.text === b.text;
    if (a.kind === 'bytes' && b.kind === 'bytes') return sameBytes(a.data, b.data);
    return false;
  }
  if (now.status === 'too-large' && next.status === 'too-large') return now.size === next.size;
  if (now.status === 'error' && next.status === 'error') return now.message === next.message;
  return now.status === next.status && now.status !== 'loading';
}

interface PreviewTabProps {
  api: FrameApi;
  tab: Tab;
  entry: PreviewEntry;
  /** A text kind's toggle, and the way back to its source when the preview fails. */
  toggle?: { node: ReactNode; showSource(): void };
}

/** A file in its viewer (preview/registry.ts), inside the shell's header and states. */
function PreviewTab({ api, tab, entry, toggle }: PreviewTabProps): JSX.Element {
  const { repo, path } = parseFileTabId(tab.id);
  const scope = tab.scope ?? CHECKOUT;
  const editable = scope.kind === 'checkout';
  const local = api.host === undefined;
  const openLabel = editorLabel(api);
  const { store, state } = useScope(api);
  const target: ReadTarget = { workspace: api.workspace, repo, scope };
  const targetRef = useRef(target);
  targetRef.current = target;
  const [load, setLoad] = useState<PreviewLoad>({ status: 'loading' });
  const baseTitle = stripDirtyMark(tab.title);
  // One function for the tab's life, so a viewer may depend on it in an effect.
  const readBytes = useCallback((other: string) => filesApi.bytes(targetRef.current, other), []);

  const readPreview = useCallback(async (): Promise<PreviewLoad> => {
    const tooLarge = (size: number): PreviewLoad | undefined => (size > entry.maxBytes ? { status: 'too-large', size, limit: entry.maxBytes } : undefined);
    const readBytesOf = async (): Promise<PreviewLoad | 'unsupported'> => {
      const read = await filesApi.bytes(targetRef.current, path);
      if (read.kind === 'unsupported') return 'unsupported';
      if (read.kind === 'too-large') return { status: 'too-large', size: read.size, limit: Math.min(read.limit, entry.maxBytes) };
      return tooLarge(read.size) ?? { status: 'ready', file: { kind: 'bytes', data: read.data, contentType: read.contentType } };
    };
    try {
      if (entry.needsBytes) {
        const read = await readBytesOf();
        return read === 'unsupported' ? { status: 'source' } : read;
      }
      const read = await filesApi.content(targetRef.current, path);
      if (read.kind === 'binary') return { status: 'source' };
      if (read.kind === 'too-large') {
        // Past the text read's cap, a text kind whose cap is higher previews the bytes (types.ts, maxBytes).
        const refused: PreviewLoad = { status: 'too-large', size: read.size, limit: Math.min(read.limit, entry.maxBytes) };
        if (read.size > entry.maxBytes || entry.maxBytes <= read.limit) return refused;
        const bytes = await readBytesOf();
        return bytes === 'unsupported' ? refused : bytes;
      }
      // Unsaved edits are what the source shows, so the preview draws them too (drafts.ts).
      return tooLarge(read.size) ?? { status: 'ready', file: { kind: 'text', text: (editable ? getDraft(tab.key)?.text : undefined) ?? read.text } };
    } catch (error) {
      const gone = error instanceof FilesError && error.code === 'gone';
      if (gone) store.fallBack(repo, describeError(error));
      return { status: 'error', message: describeError(error), gone };
    }
  }, [entry, path, repo, store, editable, tab.key]);

  useEffect(() => {
    let live = true;
    setLoad({ status: 'loading' });
    void readPreview().then((next) => { if (live) setLoad(next); });
    return () => { live = false; };
  }, [readPreview]);

  // The checkout changes under the user's feet; look again when they come back to the window, as the source does.
  // The viewer is handed a new file only when it changed, so what it shows (a page, a sheet) stays put otherwise.
  useEffect(() => {
    if (!editable) return undefined;
    let live = true;
    const onFocus = (): void => {
      void readPreview().then((next) => { if (live) setLoad((now) => (sameLoad(now, next) ? now : next)); });
    };
    window.addEventListener('focus', onFocus);
    return () => {
      live = false;
      window.removeEventListener('focus', onFocus);
    };
  }, [editable, readPreview]);

  if (load.status === 'source') return <SourceTab api={api} tab={tab} />;

  const shell = async (action: 'reveal' | 'openInEditor'): Promise<void> => {
    const result = await window.ordewell.shell[action]({ repo, path });
    if (!result.ok) api.announce(result.message ?? 'That did not work.');
  };
  const checkout = (): void => openFile(api, repo, path, CHECKOUT, { preview: false });
  const label = `${repo === '.' ? '' : `${repo}/`}${path}`;
  const scopeLabel = scopeName(scope, state.session);
  // Where a failed or refused preview leads: the source of a text kind, an editor for the file on disk.
  const ways = (
    <>
      {toggle && <Button size="sm" onClick={toggle.showSource}>Show source</Button>}
      {editable && openLabel && <Button size="sm" icon={SquareArrowOutUpRight} onClick={() => void shell('openInEditor')}>{openLabel}</Button>}
      {!editable && <Button size="sm" onClick={checkout}>Open Your checkout</Button>}
    </>
  );

  let body: JSX.Element;
  if (load.status === 'loading') body = <PreviewSkeleton label={`Loading ${baseTitle}`} />;
  else if (load.status === 'too-large') body = <PreviewTooLarge size={load.size} limit={load.limit} actions={ways} />;
  else if (load.status === 'error') {
    body = (
      <div className="fv-state">
        <EmptyState icon={load.gone ? FileX : FileWarning} title={load.gone ? 'This file is gone' : 'The file could not be read'} body={<span role="alert">{load.message}</span>} action={ways} />
      </div>
    );
  } else {
    body = (
      <ViewerHost
        key={`${tab.key}:${entry.kind}`}
        entry={entry}
        label={`Loading ${baseTitle}`}
        actions={ways}
        path={path}
        file={load.file}
        readBytes={readBytes}
        fallback={<SourceFallback target={target} path={path} tabKey={tab.key} />}
      />
    );
  }

  return (
    <div className="ft">
      <FileHeader
        label={baseTitle}
        path={label}
        scope={<ScopeBadge name={scopeLabel} readOnly={!editable} />}
        actions={(
          <>
            {toggle?.node}
            {editable && openLabel && <IconButton icon={SquareArrowOutUpRight} label={openLabel} onClick={() => void shell('openInEditor')} />}
            {editable && local && <IconButton icon={FolderOpen} label={revealLabel(api.platform)} onClick={() => void shell('reveal')} />}
          </>
        )}
      />
      {body}
    </div>
  );
}

/** A file with a viewer: its preview, or for a text kind the source, as the toggle was left. */
function PreviewableTab({ api, tab, entry }: { api: FrameApi; tab: Tab; entry: PreviewEntry }): JSX.Element {
  const [view, setView] = useState<PreviewView>(() => viewOf(tab.key, entry));
  const choose = useCallback((next: PreviewView): void => {
    setViewOf(tab.key, next);
    setView(next);
  }, [tab.key]);
  const flip = useCallback((): void => {
    setView((now) => {
      const next = now === 'source' ? 'preview' : 'source';
      setViewOf(tab.key, next);
      return next;
    });
  }, [tab.key]);

  useEffect(() => {
    if (!entry.toggle) return undefined;
    return onPreviewToggle((key) => { if (key === tab.key) flip(); });
  }, [entry.toggle, tab.key, flip]);

  if (!entry.toggle) return <PreviewTab api={api} tab={tab} entry={entry} />;
  const node = <ViewToggle view={view} onChange={choose} platform={api.platform} />;
  if (view === 'source') return <SourceTab api={api} tab={tab} toggle={{ node, flip }} />;
  return <PreviewTab api={api} tab={tab} entry={entry} toggle={{ node, showSource: () => choose('source') }} />;
}

/** The registry decides first (preview/registry.ts): a file it names opens in its viewer, any other as before. */
function FileTab({ api, tab }: { api: FrameApi; tab: Tab }): JSX.Element {
  const entry = previewFor(parseFileTabId(tab.id).path);
  // Keyed: the view a tab was left on is its own, never the last file's.
  return entry ? <PreviewableTab key={tab.key} api={api} tab={tab} entry={entry} /> : <SourceTab api={api} tab={tab} />;
}

export function register(api: FrameApi): Unregister {
  return api.registerTabKind({
    kind: 'file',
    icon: FileText,
    render: (tab) => <FileTab api={api} tab={tab} />,
    previewToggle: (tab) => (hasPreviewToggle(parseFileTabId(tab.id).path) ? () => requestPreviewToggle(tab.key) : undefined),
  });
}
