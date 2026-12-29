import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { FileQuestion, FileText, FileWarning, FileX, FolderOpen, Save, SquareArrowOutUpRight } from 'lucide-react';
import { Badge, Button, EmptyState, IconButton } from '@ordewell/ui/design';
import { describeError, filesApi, FilesError, type FileContent, type FileLink, type ReadTarget } from '../../files/api';
import type { FrameApi, Tab, Unregister, ViewScope } from '../../frame/api';
import type { EditorHandle } from '../../monaco';
import { useEditors } from '../../editors';
import { useDaemonReturns } from '../../useDaemonReturns';
import { daemonHost } from '../../session/DaemonHost';
import { scopeName } from '../scope/scopeStore';
import { useScope } from '../scope/useScope';
import { getDraft, stripDirtyMark } from './drafts';
import { EditorPane } from './EditorPane';
import { fileBufferFor } from './fileBuffer';
import { Banner, EditorSkeleton, FileHeader, formatSize, LinkNote, ScopeBadge } from './fileView';
import { hasAnchor, hasLine, linkOfTab, onAnchorRequest, onLineRequest, openFile, parseFileTabId, takeAnchor, takeLine } from './fileTabs';
import { placeName } from './links';
import { hasPreviewToggle, previewFor } from './preview/registry';
import { isBinaryDelimited } from './preview/sheet/delimited';
import { PreviewSkeleton, PreviewTooLarge, ViewerHost, ViewToggle } from './preview/shell';
import { onPreviewToggle, requestPreviewToggle, setViewOf, viewOf } from './preview/toggle';
import type { PreviewEntry, PreviewFile, PreviewView } from './preview/types';
import { revealInTree } from './reveal';
import { openInEditor } from './openInEditor';
import { editorLabel, revealLabel } from './shellLabels';
import './explorer.css';

const CHECKOUT: ViewScope = { kind: 'checkout' };

/** The header's line on a link, for a tab on the link or one a link opened; undefined for any other file. */
function useLinkNote(api: FrameApi, tab: Tab, link: FileLink | undefined, edits: boolean): JSX.Element | undefined {
  const via = useSyncExternalStore(linkOfTab.subscribe, () => linkOfTab.get(tab.key));
  const { repo, path } = parseFileTabId(tab.id);
  const real = link?.to === 'file' ? link : via !== undefined ? { repo, path } : undefined;
  if (!real) return undefined;
  return (
    <LinkNote
      {...(link === undefined && via !== undefined ? { link: via } : {})}
      place={placeName(real.repo, real.path)}
      edits={edits}
      onShow={() => revealInTree(api, real.repo, real.path, tab.scope ?? CHECKOUT)}
    />
  );
}

interface SourceTabProps {
  api: FrameApi;
  tab: Tab;
  /** The source/preview toggle, for a file that has one; Mod+Shift+V inside Monaco flips it too. */
  toggle?: { node: ReactNode; flip(): void };
  /** Focus Monaco once it is made: the view was flipped to the source, so the keyboard follows. Read when the tab mounts. */
  focus?: boolean;
}

/** A file in Monaco, or the notice for one it cannot open: the tab as it was before previews. */
function SourceTab({ api, tab, toggle, focus = false }: SourceTabProps): JSX.Element {
  const { repo, path } = parseFileTabId(tab.id);
  const scope = tab.scope ?? CHECKOUT;
  const editable = scope.kind === 'checkout';
  // Reveal acts on this machine, where a remote window's file is not (ADR-0084 M10).
  const local = api.host === undefined;
  const openLabel = editorLabel(api, useEditors());
  const { state } = useScope(api);
  // By its key: a new title is no other file.
  const buffer = useMemo(() => fileBufferFor(api, tab), [api, tab.key]);
  const { load, text, reloads, dirty, conflict, saving, saveError } = useSyncExternalStore(buffer.subscribe, buffer.getSnapshot);
  const editor = useRef<EditorHandle>();
  const focusOnReady = useRef(focus);
  const baseTitle = stripDirtyMark(tab.title);

  const content = load.status === 'ready' ? load.content : undefined;
  const canEdit = editable && content?.kind === 'text';
  const linkNote = useLinkNote(api, tab, content?.link, canEdit);

  useEffect(() => buffer.attach(), [buffer]);
  const returns = useDaemonReturns(load.status === 'error');
  useEffect(() => { if (returns > 0) buffer.retry(); }, [buffer, returns]);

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

  const save = (overwrite = false): void => {
    if (editor.current) void buffer.save(editor.current.getText(), overwrite);
  };

  const reveal = async (): Promise<void> => {
    const result = await window.ordewell.shell.reveal({ repo, path });
    if (!result.ok) api.announce(result.message ?? 'That did not work.');
  };
  const openOutside = (): void => {
    const line = editor.current?.line();
    // The cursor starts on line 1: there, the user has not said where, and the editor keeps its own place in the file.
    void openInEditor(api, { repo, path, ...(line !== undefined && line > 1 ? { line } : {}) });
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

  const { content: shown } = load;
  return (
    <div className="ft">
      <FileHeader
        label={`${baseTitle}`}
        path={label}
        note={linkNote}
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
            {canEdit && dirty && <Button size="sm" onClick={buffer.discard}>Revert</Button>}
            {canEdit && <Button variant="primary" size="sm" icon={Save} disabled={!dirty || saving} onClick={() => save()}>Save</Button>}
            {editable && openLabel && <IconButton icon={SquareArrowOutUpRight} label={openLabel} onClick={openOutside} />}
            {editable && local && <IconButton icon={FolderOpen} label={revealLabel(api.platform)} onClick={() => void reveal()} />}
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
              <Button size="sm" onClick={buffer.discard}>Reload from disk</Button>
              <Button size="sm" variant="danger" onClick={() => save(true)}>Overwrite the file</Button>
            </>
          )}
        >
          {conflict === 'stale'
            ? `${baseTitle} changed on disk since you opened it, so it was not saved.`
            : `${baseTitle} changed on disk while you have unsaved changes.`}
        </Banner>
      )}
      {saveError && !conflict && <Banner tone="attention" role="alert">{saveError}</Banner>}
      {shown.kind === 'text' ? (
        <EditorPane
          modelKey={tab.key}
          path={path}
          text={text}
          reloads={reloads}
          readOnly={!editable}
          handle={editor}
          onChange={buffer.type}
          onSave={() => save()}
          {...(toggle ? { onTogglePreview: toggle.flip } : {})}
          onReady={() => {
            const line = takeLine(tab.key);
            if (line !== undefined) editor.current?.revealLine(line);
            if (focusOnReady.current) editor.current?.focus();
          }}
        />
      ) : (
        <FileNotice content={shown} action={editable && openLabel ? <Button size="sm" icon={SquareArrowOutUpRight} onClick={openOutside}>{openLabel}</Button> : undefined} />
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
  // Each pane reads the file for itself, so each has its own buffer.
  const id = useId();
  const targetRef = useRef(target);
  targetRef.current = target;
  const returns = useDaemonReturns(content?.kind === 'failed');
  useEffect(() => {
    let live = true;
    filesApi.content(targetRef.current, path).then(
      (read) => { if (live) setContent(read); },
      (error: unknown) => { if (live) setContent({ kind: 'failed', message: describeError(error) }); },
    );
    return () => { live = false; };
  }, [path, returns]);
  if (content === undefined) return <EditorSkeleton label="Loading…" />;
  if (content.kind === 'failed') return <div className="fv-state"><EmptyState icon={FileWarning} title="The file could not be read" body={<span role="alert">{content.message}</span>} /></div>;
  if (content.kind !== 'text') return <FileNotice content={content} />;
  return <EditorPane modelKey={`${tabKey}:fallback${id}`} path={path} text={content.text} readOnly handle={handle} />;
}

type PreviewLoad =
  | { status: 'loading' }
  | { status: 'error'; message: string; gone: boolean }
  | { status: 'too-large'; size: number; limit: number; link?: FileLink }
  /** The daemon sent no preview's worth: older than bytes reads, or a text kind that is not text. The tab shows the source. */
  | { status: 'source' }
  | { status: 'ready'; file: PreviewFile; link?: FileLink };

interface PreviewTabProps {
  api: FrameApi;
  tab: Tab;
  entry: PreviewEntry;
  /** A text kind's toggle, and the way back to its source when the preview fails. */
  toggle?: { node: ReactNode; showSource(): void };
  /** Focus the viewer once it is drawn: the view was flipped to the preview. Read when the tab mounts. */
  focus?: boolean;
}

/** A file in its viewer (preview/registry.ts), inside the shell's header and states. */
function PreviewTab({ api, tab, entry, toggle, focus = false }: PreviewTabProps): JSX.Element {
  const { repo, path } = parseFileTabId(tab.id);
  const scope = tab.scope ?? CHECKOUT;
  const editable = scope.kind === 'checkout';
  const local = api.host === undefined;
  const openLabel = editorLabel(api, useEditors());
  const { store, state } = useScope(api);
  const target: ReadTarget = { workspace: api.workspace, repo, scope };
  const targetRef = useRef(target);
  targetRef.current = target;
  const [load, setLoad] = useState<PreviewLoad>({ status: 'loading' });
  const focusViewer = useRef(focus);
  const baseTitle = stripDirtyMark(tab.title);
  const linkNote = useLinkNote(api, tab, load.status === 'ready' || load.status === 'too-large' ? load.link : undefined, editable && toggle !== undefined);
  // One function for the tab's life, so a viewer may depend on it in an effect.
  const readBytes = useCallback((other: string, unlessHash?: string) => filesApi.bytes(targetRef.current, other, unlessHash), []);
  const openOther = useCallback((other: string) => openFile(api, repo, other, scope, { preview: false }), [api, repo, scope]);
  const openPreviewOf = useCallback((other: string, anchor: string) => openFile(api, repo, other, scope, { preview: false, anchor }), [api, repo, scope]);
  // A heading a link from another document asked for (fileTabs.ts, requestAnchor), a new object each time it is asked.
  const [anchor, setAnchor] = useState(() => { const asked = takeAnchor(tab.key); return asked ? { fragment: asked } : undefined; });
  useEffect(() => onAnchorRequest((key) => {
    const asked = key === tab.key ? takeAnchor(key) : undefined;
    if (asked) setAnchor({ fragment: asked });
  }), [tab.key]);

  const returns = useDaemonReturns(load.status === 'error');
  useEffect(() => {
    let live = true;
    setLoad({ status: 'loading' });
    let link: FileLink | undefined;
    const settle = (next: PreviewLoad): void => { if (live) setLoad(link && (next.status === 'ready' || next.status === 'too-large') ? { ...next, link } : next); };
    const tooLarge = (size: number): PreviewLoad | undefined => (size > entry.maxBytes ? { status: 'too-large', size, limit: entry.maxBytes } : undefined);
    // Unsaved edits are what the source shows, so the preview draws them too (drafts.ts): as text, with no hash of the file on disk.
    const draft = entry.toggle && editable ? getDraft(tab.key)?.text : undefined;
    // The bytes, as a byte kind reads them and a text kind with a bytes fallback does (types.ts); `refused` where there are none.
    const asBytes = async (refused: PreviewLoad): Promise<PreviewLoad> => {
      const read = await filesApi.bytes(targetRef.current, path);
      if (read.kind === 'unsupported' || read.kind === 'unchanged') return refused;
      link = read.link;
      if (read.kind === 'too-large') return { status: 'too-large', size: read.size, limit: Math.min(read.limit, entry.maxBytes) };
      // A zip named .csv is binary, not text in some other encoding: the source's binary notice, as before previews.
      if (entry.bytesFallback && isBinaryDelimited(read.data)) return refused;
      if (draft !== undefined) return tooLarge(read.size) ?? { status: 'ready', file: { kind: 'text', text: draft } };
      return tooLarge(read.size) ?? { status: 'ready', file: { kind: 'bytes', data: read.data, contentType: read.contentType, ...(read.hash !== undefined ? { hash: read.hash } : {}) } };
    };
    void (async () => {
      try {
        if (entry.needsBytes) {
          settle(await asBytes({ status: 'source' }));
          return;
        }
        const read = await filesApi.content(targetRef.current, path);
        link = read.link;
        if (read.kind === 'binary') settle(entry.bytesFallback ? await asBytes({ status: 'source' }) : { status: 'source' });
        // Past the text read's cap, a text kind whose own cap is higher (delimited text) previews the bytes (types.ts, maxBytes).
        else if (read.kind === 'too-large') {
          const refused: PreviewLoad = { status: 'too-large', size: read.size, limit: Math.min(read.limit, entry.maxBytes) };
          settle(read.size > entry.maxBytes || entry.maxBytes <= read.limit ? refused : await asBytes(refused));
        } else settle(tooLarge(read.size) ?? { status: 'ready', file: draft !== undefined ? { kind: 'text', text: draft } : { kind: 'text', text: read.text, hash: read.hash } });
      } catch (error) {
        const gone = error instanceof FilesError && error.code === 'gone';
        if (gone) store.fallBack(repo, describeError(error));
        settle({ status: 'error', message: describeError(error), gone });
      }
    })();
    return () => { live = false; };
  }, [entry, path, repo, store, editable, tab.key, returns]);

  if (load.status === 'source') return <SourceTab api={api} tab={tab} />;

  const reveal = async (): Promise<void> => {
    const result = await window.ordewell.shell.reveal({ repo, path });
    if (!result.ok) api.announce(result.message ?? 'That did not work.');
  };
  const openOutside = (): void => { void openInEditor(api, { repo, path }); };
  const checkout = (): void => openFile(api, repo, path, CHECKOUT, { preview: false });
  const label = `${repo === '.' ? '' : `${repo}/`}${path}`;
  const scopeLabel = scopeName(scope, state.session);
  // Where a failed or refused preview leads: the source of a text kind, an editor for the file on disk.
  const ways = (
    <>
      {toggle && <Button size="sm" onClick={toggle.showSource}>Show source</Button>}
      {editable && openLabel && <Button size="sm" icon={SquareArrowOutUpRight} onClick={openOutside}>{openLabel}</Button>}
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
        fileKey={tab.key}
        file={load.file}
        readBytes={readBytes}
        openFile={openOther}
        openPreview={openPreviewOf}
        {...(anchor ? { anchor } : {})}
        fallback={<SourceFallback target={target} path={path} tabKey={tab.key} />}
        autoFocus={focusViewer.current}
      />
    );
  }

  return (
    <div className="ft">
      <FileHeader
        label={baseTitle}
        path={label}
        note={linkNote}
        scope={<ScopeBadge name={scopeLabel} readOnly={!editable} />}
        actions={(
          <>
            {toggle?.node}
            {editable && openLabel && <IconButton icon={SquareArrowOutUpRight} label={openLabel} onClick={openOutside} />}
            {editable && local && <IconButton icon={FolderOpen} label={revealLabel(api.platform)} onClick={() => void reveal()} />}
          </>
        )}
      />
      {body}
    </div>
  );
}

/**
 * A file with a viewer: its preview, or where it has a toggle its source, as
 * the toggle was left. A line asked for (a search result) is in the source,
 * so a tab asked for one shows its source. The keyboard follows a flip.
 */
function PreviewableTab({ api, tab, entry }: { api: FrameApi; tab: Tab; entry: PreviewEntry }): JSX.Element {
  const [view, setView] = useState<PreviewView>(() => {
    if (entry.toggle && hasAnchor(tab.key)) {
      setViewOf(tab.key, 'preview');
      return 'preview';
    }
    if (!entry.toggle || !hasLine(tab.key)) return viewOf(tab.key, entry);
    setViewOf(tab.key, 'source');
    return 'source';
  });
  // Whether the view about to be drawn takes the keyboard: a flip yes, a line request no.
  const focusNext = useRef(false);
  const choose = useCallback((next: PreviewView, focus = true): void => {
    focusNext.current = focus;
    setViewOf(tab.key, next);
    setView(next);
  }, [tab.key]);
  const flip = useCallback((): void => {
    focusNext.current = true;
    setView((now) => {
      const next = now === 'source' ? 'preview' : 'source';
      setViewOf(tab.key, next);
      return next;
    });
  }, [tab.key]);

  useEffect(() => {
    if (!entry.toggle) return undefined;
    const offToggle = onPreviewToggle((key) => { if (key === tab.key) flip(); });
    const offLine = onLineRequest((key) => { if (key === tab.key && hasLine(key)) choose('source', false); });
    const offAnchor = onAnchorRequest((key) => { if (key === tab.key && hasAnchor(key)) choose('preview'); });
    return () => { offToggle(); offLine(); offAnchor(); };
  }, [entry.toggle, tab.key, flip, choose]);

  if (!entry.toggle) return <PreviewTab api={api} tab={tab} entry={entry} />;
  const node = <ViewToggle view={view} onChange={choose} platform={api.platform} />;
  if (view === 'source') return <SourceTab api={api} tab={tab} toggle={{ node, flip }} focus={focusNext.current} />;
  return <PreviewTab api={api} tab={tab} entry={entry} toggle={{ node, showSource: () => choose('source') }} focus={focusNext.current} />;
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
    // The source's text, or in a preview the document.
    entry: '.monaco-editor .inputarea, .monaco-editor .native-edit-context, .pv-host [tabindex="0"]',
    render: (tab) => <FileTab api={api} tab={tab} />,
    previewToggle: (tab) => (hasPreviewToggle(parseFileTabId(tab.id).path) ? () => requestPreviewToggle(tab.key) : undefined),
  });
}
