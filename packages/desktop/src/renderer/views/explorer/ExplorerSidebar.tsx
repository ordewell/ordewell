import { uiText } from '@ordewell/core/plan-utils';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MutableRefObject } from 'react';
import { ChevronDown, ChevronRight, File as FileIcon, FileSearch, Folder, FolderOpen, FolderGit2, FolderX, Link2, Lock, RefreshCw, Search, SquareArrowOutUpRight, TextSearch } from 'lucide-react';
import { Badge, Button, EmptyState, Icon, IconButton } from '@ordewell/ui/design';
import { describeError, filesApi, FilesError, type FindMatch, type ReadTarget, type TreeEntry } from '../../files/api';
import type { FrameApi, Unregister, ViewScope } from '../../frame/api';
import { all } from '../Stub';
import { openRun } from '../git/gitActions';
import { folderIsView, scopeName, viewRepos, WORKSPACE, type ScopeSession } from '../scope/scopeStore';
import { useScope } from '../scope/useScope';
import { useEditors } from '../../editors';
import { useDaemonReturns } from '../../useDaemonReturns';
import { openFile } from './fileTabs';
import { linkTitle, openLink, placeName } from './links';
import { revealRequests } from './reveal';
import { openInEditor } from './openInEditor';
import { editorLabel, revealLabel } from './shellLabels';
import { flatten, isExpandable, windowOf, type Row } from './treeModel';
import { useTree } from './useTree';
import './explorer.css';

/** A list row is 28 (design.md, Design tokens); the tree's windowing and its CSS share it. */
const ROW_HEIGHT = 28;
/** Before the pane has a measured height (and in a test with no layout), draw this much. */
const FALLBACK_VIEWPORT = 480;

/** A request from quick open (Mod+P) to put the cursor in the search box, from outside the sidebar. */
let focusWanted = false;
const focusListeners = new Set<() => void>();
function requestSearchFocus(): void {
  focusWanted = true;
  for (const listener of focusListeners) listener();
}

/** The header's refresh button lives in the section header, outside the tree it reloads. */
const reloadListeners = new Set<() => void>();

const STATUS_WORDS: Record<string, string> = { M: 'Modified', A: 'Added', D: 'Deleted', '?': 'Untracked', U: 'Conflicted' };

function taskLabel(session: ScopeSession | undefined, taskId: string): string {
  const task = session?.tasks.find((t) => t.id === taskId);
  return task ? `Task #${task.order}: ${task.title}` : `Task ${taskId}`;
}

function taskChip(session: ScopeSession | undefined, taskId: string): string {
  const task = session?.tasks.find((t) => t.id === taskId);
  return task ? `#${task.order}` : 'task';
}

/** Why a repository inside the one shown does not open: its files are its own workspace's, or a submodule's of a commit. */
function notListed(path: string): string {
  return uiText('{path} is a repository of its own, so its files are not shown here. Open its folder as a workspace to see them.', { path });
}

function EntryIcon({ entry, expanded }: { entry: TreeEntry; expanded: boolean }): JSX.Element {
  if (entry.kind === 'directory') return <Icon icon={expanded ? FolderOpen : Folder} size={16} />;
  if (entry.kind === 'repository') return <Icon icon={FolderGit2} size={16} />;
  if (entry.kind === 'symlink') return <Icon icon={Link2} size={16} />;
  return <Icon icon={FileIcon} size={16} />;
}

interface TreeProps {
  api: FrameApi;
  target: ReadTarget;
  session: ScopeSession | undefined;
  onGone(message: string): void;
  /** Says why a row did not open. */
  onSay(message: string): void;
  /** Bumped by the header's refresh button. */
  reloadKey: number;
  /** In the workspace folder's view, a repository row opens that repository's own: its git and its scopes. */
  onRepository?(repo: string): void;
}

function Tree({ api, target, session, onGone, onSay, reloadKey, onRepository }: TreeProps): JSX.Element {
  const scopeId = `${target.repo}|${JSON.stringify(target.scope)}`;
  const tree = useTree(target, scopeId, onGone);
  const rows = useMemo(() => flatten(tree.dirs, tree.expanded), [tree.dirs, tree.expanded]);
  const { reload } = tree;
  useEffect(() => { if (reloadKey > 0) reload(); }, [reloadKey, reload]);
  const scroller = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewport, setViewport] = useState(FALLBACK_VIEWPORT);
  const [focused, setFocused] = useState(0);
  // The row the tree was asked to show: marked until another is used, as a click elsewhere leaves it no focus ring.
  const [selected, setSelected] = useState<string>();
  const wanted = useSyncExternalStore(revealRequests.subscribe, revealRequests.get);
  const checkout = target.scope.kind === 'checkout';
  const openLabel = editorLabel(api, useEditors());
  const hasTree = !(rows.length === 1 && rows[0]?.type === 'note' && rows[0].depth === 0);

  // Another scope starts at its top: the row focused in the last one may not exist in this one.
  useEffect(() => { setFocused(0); setSelected(undefined); }, [scopeId]);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    // A scroller drawn again after a loading state starts at the top; the window kept from the old one would draw no rows.
    setScrollTop(el.scrollTop);
    const measure = (): void => setViewport(el.clientHeight || FALLBACK_VIEWPORT);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
    // The scroller is not drawn while a root state stands in for it.
  }, [hasTree]);

  const { start, end } = windowOf(rows.length, scrollTop, viewport, ROW_HEIGHT);
  const rootNote = rows.length === 1 && rows[0]?.type === 'note' && rows[0].depth === 0 ? rows[0] : undefined;

  const reveal = (index: number): void => {
    const el = scroller.current;
    if (!el) return;
    const top = index * ROW_HEIGHT;
    if (top < el.scrollTop) el.scrollTop = top;
    else if (top + ROW_HEIGHT > el.scrollTop + viewport) el.scrollTop = top + ROW_HEIGHT - viewport;
    setScrollTop(el.scrollTop);
  };
  const focusRow = (index: number): void => {
    const next = Math.max(0, Math.min(rows.length - 1, index));
    setFocused(next);
    reveal(next);
    requestAnimationFrame(() => scroller.current?.querySelector<HTMLElement>(`[data-index="${next}"]`)?.focus());
  };

  // Opens the way down to what was asked for, a folder per read, then selects it.
  useEffect(() => {
    if (!wanted || wanted.repo !== target.repo || tree.scopeId !== scopeId) return;
    const give = (why?: string): void => { revealRequests.done(); if (why) onSay(why); };
    const place = placeName(wanted.repo, wanted.path);
    let dir = '';
    for (const segment of wanted.path === '' ? [] : wanted.path.split('/')) {
      const state = tree.dirs.get(dir);
      if (!state?.entries) { if (state?.error) give(state.error); return; }
      const path = dir ? `${dir}/${segment}` : segment;
      const entry = state.entries.find((e) => e.path === path);
      if (!entry) { if (!state.loading) give(uiText('{place} is not in the tree as it was last read. Refresh the tree and try again.', { place })); return; }
      if (path !== wanted.path && !isExpandable(entry)) { give(entry.kind === 'repository' ? notListed(path) : uiText('{place} is not in this tree.', { place })); return; }
      if (isExpandable(entry) && !tree.expanded.has(path)) { tree.expand(path); return; }
      dir = path;
    }
    const index = wanted.path === '' ? 0 : rows.findIndex((row) => row.type === 'entry' && row.entry.path === wanted.path);
    if (index < 0 || rows[index]?.type !== 'entry') { if (tree.dirs.get('')?.entries) give(); return; }
    if (wanted.path !== '') setSelected(wanted.path);
    focusRow(index);
    give();
  });

  const activate = (entry: TreeEntry, keep: boolean): void => {
    setSelected(undefined);
    if (isExpandable(entry)) { tree.toggle(entry.path); return; }
    if (entry.kind === 'repository') { if (onRepository) onRepository(entry.path); else onSay(notListed(entry.path)); return; }
    if (entry.kind === 'symlink') { openLink(api, target, entry.path, entry.link, keep, onSay); return; }
    openFile(api, target.repo, entry.path, target.scope, { preview: !keep });
  };

  const onKey = (event: KeyboardEvent): void => {
    const row = rows[focused];
    const entry = row?.type === 'entry' ? row.entry : undefined;
    switch (event.key) {
      case 'ArrowDown': event.preventDefault(); focusRow(focused + 1); break;
      case 'ArrowUp': event.preventDefault(); focusRow(focused - 1); break;
      case 'Home': event.preventDefault(); focusRow(0); break;
      case 'End': event.preventDefault(); focusRow(rows.length - 1); break;
      case 'ArrowRight':
        if (entry && isExpandable(entry)) { event.preventDefault(); if (row?.type === 'entry' && row.expanded) focusRow(focused + 1); else tree.expand(entry.path); }
        break;
      case 'ArrowLeft':
        if (entry && row?.type === 'entry') {
          event.preventDefault();
          if (isExpandable(entry) && row.expanded) tree.collapse(entry.path);
          else {
            const parentDepth = row.depth - 1;
            for (let i = focused - 1; i >= 0 && parentDepth >= 0; i--) {
              const above = rows[i];
              if (above?.type === 'entry' && above.depth === parentDepth) { focusRow(i); break; }
            }
          }
        }
        break;
      case 'Enter': case ' ': if (entry) { event.preventDefault(); activate(entry, true); } break;
      default:
    }
  };

  // A scope's task shows on its card in the plan list, its session opened first when another is.
  const openTask = (taskId: string): void => {
    if (session) void openRun(api, { sessionId: session.sessionId, taskId });
  };

  if (rootNote?.tone === 'empty') return <EmptyState className="ex-state" icon={Folder} title={uiText("This folder is empty")} />;
  if (rootNote?.tone === 'error') {
    return <EmptyState className="ex-state" icon={FolderX} title={uiText('The files could not be read')} body={rootNote.text} action={<Button size="sm" icon={RefreshCw} onClick={reload}>{uiText('Try again')}</Button>} />;
  }
  if (rootNote?.tone === 'loading') return <Skeleton />;

  return (
    <div
      ref={scroller}
      className="ex-tree"
      role="tree"
      aria-label={`Files in ${scopeName(target.scope, session)}`}
      onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
      onKeyDown={onKey}
    >
      <div style={{ height: rows.length * ROW_HEIGHT, position: 'relative' }}>
        {rows.slice(start, end).map((row, offset) => {
          const index = start + offset;
          return (
            <TreeRow
              key={row.type === 'entry' ? row.entry.path : row.key}
              row={row}
              index={index}
              total={rows.length}
              focused={index === focused}
              selected={row.type === 'entry' && row.entry.path === selected}
              checkout={checkout}
              platform={api.platform}
              session={session}
              onFocus={() => setFocused(index)}
              onActivate={activate}
              opensRepository={onRepository !== undefined}
              onTask={openTask}
              local={api.host === undefined}
              editorLabel={openLabel}
              onReveal={(entry) => void revealFile(api, target.repo, entry.path)}
              onEditor={(entry) => void openInEditor(api, { repo: target.repo, path: entry.path })}
            />
          );
        })}
      </div>
    </div>
  );
}

async function revealFile(api: FrameApi, repo: string, path: string): Promise<void> {
  const result = await window.ordewell.shell.reveal({ repo, path });
  if (!result.ok) api.announce(result.message ?? uiText('That did not work.'));
}

interface RowProps {
  row: Row;
  index: number;
  total: number;
  focused: boolean;
  selected: boolean;
  checkout: boolean;
  platform: string;
  session: ScopeSession | undefined;
  onFocus(): void;
  onActivate(entry: TreeEntry, keep: boolean): void;
  /** Whether a repository row opens that repository, rather than saying why it does not. */
  opensRepository: boolean;
  onTask(taskId: string): void;
  /** The folder is on this machine, where Reveal acts (ADR-0084 M10). */
  local: boolean;
  /** What opening a file in an editor is called, absent where it is not offered. */
  editorLabel: string | undefined;
  onReveal(entry: TreeEntry): void;
  onEditor(entry: TreeEntry): void;
}

/**
 * Every part but the name is a fixed box in a flex row, so the name is the one
 * thing that shrinks and nothing can be drawn under an icon (design.md, Layout
 * rules that prevent overlap).
 */
function TreeRow({ row, index, total, focused, selected, checkout, platform, session, onFocus, onActivate, opensRepository, onTask, local, editorLabel, onReveal, onEditor }: RowProps): JSX.Element {
  const top = index * ROW_HEIGHT;
  const guides = Array.from({ length: row.depth }, (_, level) => <span key={level} className="ex-guide" aria-hidden="true" />);
  if (row.type === 'note') {
    return (
      <div className={`ex-note ex-note-${row.tone}`} role="none" style={{ top, height: ROW_HEIGHT }}>
        {guides}
        <span className="ex-chevron" aria-hidden="true" />
        <span className="ex-note-text" title={row.text}>{row.text}</span>
      </div>
    );
  }
  const { entry } = row;
  const expandable = isExpandable(entry);
  const isLink = entry.kind === 'symlink';
  // What the row's own actions act on: a link's file or folder, and nothing for a link that leads to neither.
  const real = isLink ? (entry.link && !('why' in entry.link) ? entry.link.to : undefined) : entry.kind;
  const name = isLink ? linkTitle(entry.path, entry.link) : entry.path;
  const status = entry.status === '?' ? 'untracked' : entry.status;
  return (
    <div
      role="treeitem"
      data-index={index}
      aria-level={row.depth + 1}
      aria-posinset={index + 1}
      aria-setsize={total}
      aria-expanded={expandable ? row.expanded : undefined}
      aria-label={entry.name}
      aria-selected={selected}
      tabIndex={focused ? 0 : -1}
      className={`ex-row${entry.ignored ? ' ex-ignored' : ''}${selected ? ' ex-selected' : ''}`}
      style={{ top, height: ROW_HEIGHT }}
      title={entry.ignored ? uiText('{name} (ignored by git)', { name }) : entry.kind === 'repository' && opensRepository ? `Open the repository ${entry.path}` : name}
      onFocus={onFocus}
      onClick={() => onActivate(entry, false)}
      onDoubleClick={() => { if (!expandable) onActivate(entry, true); }}
    >
      {guides}
      <span className="ex-chevron" aria-hidden="true">{expandable && <Icon icon={row.expanded ? ChevronDown : ChevronRight} size={12} />}</span>
      <EntryIcon entry={entry} expanded={row.expanded} />
      <span className="ex-name">{entry.name}</span>
      {/* One cell, two occupants: the task and status letter at rest, the actions on hover or focus.
          Sharing the cell keeps the name's room the same either way, so nothing shifts or overlaps. */}
      <span className="ex-trail">
        <span className="ex-marks">
          {entry.taskId && (
            <button
              type="button"
              className="ex-task"
              tabIndex={-1}
              title={`Changed by ${taskLabel(session, entry.taskId)}`}
              aria-label={uiText('Changed by {taskLabel}. Open the task', { taskLabel: taskLabel(session, entry.taskId) })}
              onClick={(event) => { event.stopPropagation(); onTask(entry.taskId as string); }}
            >
              {taskChip(session, entry.taskId)}
            </button>
          )}
          {entry.status && (
            <span className={`ex-badge ex-badge-${status}`} title={STATUS_WORDS[entry.status]} aria-label={STATUS_WORDS[entry.status]}>
              {entry.status === '?' ? 'U' : entry.status}
            </span>
          )}
        </span>
        {checkout && real !== undefined && (local || (editorLabel !== undefined && real === 'file')) && (
          <span className="ex-actions">
            {local && (
              <button type="button" tabIndex={-1} title={revealLabel(platform)} aria-label={`${revealLabel(platform)}: ${entry.name}`} onClick={(event) => { event.stopPropagation(); onReveal(entry); }}>
                <Icon icon={FolderOpen} size={14} />
              </button>
            )}
            {editorLabel !== undefined && real === 'file' && (
              <button type="button" tabIndex={-1} title={editorLabel} aria-label={`${editorLabel}: ${entry.name}`} onClick={(event) => { event.stopPropagation(); onEditor(entry); }}>
                <Icon icon={SquareArrowOutUpRight} size={14} />
              </button>
            )}
          </span>
        )}
      </span>
    </div>
  );
}

/** Rows with their final height, so the tree that replaces them moves nothing (checklist S1). */
function Skeleton(): JSX.Element {
  return (
    <div className="ex-skeleton" role="status" aria-label={uiText("Loading files")} aria-busy="true">
      <span>{uiText('Loading files…')}</span>
      {[62, 44, 70, 38, 54, 48].map((width, index) => (
        <div key={index} className="ex-skeleton-row" style={{ height: ROW_HEIGHT }}>
          <span className="ex-skeleton-icon" />
          <span className="ex-skeleton-bar" style={{ width: `${width}%` }} />
        </div>
      ))}
    </div>
  );
}

type SearchMode = 'name' | 'text';

interface ResultsProps {
  api: FrameApi;
  target: ReadTarget;
  query: string;
  mode: SearchMode;
  onError(error: unknown): void;
  /** Says why a result did not open. */
  onSay(message: string): void;
  /** The search box's keys, handled here because the list knows which result is chosen. */
  keys: MutableRefObject<((event: KeyboardEvent) => void) | undefined>;
}

function Results({ api, target, query, mode, onError, onSay, keys }: ResultsProps): JSX.Element {
  const [matches, setMatches] = useState<FindMatch[]>();
  const [truncated, setTruncated] = useState(false);
  const [failed, setFailed] = useState<string>();
  const [chosen, setChosen] = useState(0);
  const scopeId = JSON.stringify([target.repo, target.scope]);
  const returns = useDaemonReturns(failed !== undefined);

  useEffect(() => {
    let live = true;
    setFailed(undefined);
    // Typing is debounced: each keystroke would otherwise walk the tree.
    const timer = setTimeout(() => {
      filesApi.find(target, query, { text: mode === 'text', limit: 100 }).then(
        (found) => { if (live) { setMatches(found.matches); setTruncated(found.truncated); setChosen(0); } },
        (error: unknown) => { if (live) { setFailed(describeError(error)); setMatches(undefined); onError(error); } },
      );
    }, 200);
    return () => { live = false; clearTimeout(timer); };
    // `target` is rebuilt every render; its identity is the repo and scope.
  }, [scopeId, query, mode, returns]);

  const open = (match: FindMatch, keep: boolean): void => {
    if (match.link) openLink(api, target, match.path, match.link, keep, onSay);
    else openFile(api, target.repo, match.path, target.scope, { preview: !keep, ...(match.line !== undefined ? { line: match.line } : {}) });
  };

  keys.current = (event) => {
    const count = matches?.length ?? 0;
    if (!count) return;
    if (event.key === 'ArrowDown') { event.preventDefault(); setChosen((n) => Math.min(count - 1, n + 1)); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); setChosen((n) => Math.max(0, n - 1)); }
    else if (event.key === 'Enter' && matches?.[chosen]) { event.preventDefault(); open(matches[chosen] as FindMatch, true); }
  };
  useEffect(() => () => { keys.current = undefined; }, [keys]);

  if (failed) return <EmptyState className="ex-state" icon={FileSearch} title={uiText('The search could not run')} body={failed} />;
  if (!matches) return <Skeleton />;
  if (matches.length === 0) return <EmptyState className="ex-state" icon={FileSearch} title={mode === 'text' ? uiText('No line matches') : uiText('No file matches')} />;
  return (
    <ul className="ex-results" aria-label={uiText("Search results")}>
      {matches.map((match, index) => {
        const at = match.path.lastIndexOf('/');
        const base = match.path.slice(at + 1);
        const dir = at < 0 ? '' : match.path.slice(0, at);
        const where = match.link ? linkTitle(match.path, match.link) : match.line !== undefined ? `${match.path}:${match.line}` : match.path;
        return (
        <li key={`${match.path}:${match.line ?? ''}`}>
          <button
            type="button"
            className={index === chosen ? 'ex-result ex-result-chosen' : 'ex-result'}
            onClick={() => open(match, false)}
            onDoubleClick={() => open(match, true)}
          >
            <span className="ex-result-path" title={where}>
              <span className="ex-result-name">{base}</span>
              {match.link && <Icon icon={Link2} size={12} />}
              {match.line !== undefined && <span className="ex-result-line">:{match.line}</span>}
              {dir && <span className="ex-result-dir">{dir}</span>}
            </span>
            {match.preview && <span className="ex-result-preview">{match.preview}</span>}
          </button>
        </li>
        );
      })}
      {truncated && <li className="ex-more">{uiText('Showing the first {length}. Narrow the search.', { length: matches.length })}</li>}
    </ul>
  );
}

function ExplorerTree({ api }: { api: FrameApi }): JSX.Element {
  const { store, state } = useScope(api);
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [mode, setMode] = useState<SearchMode>('name');
  const [reloadKey, setReloadKey] = useState(0);
  const resultKeys = useRef<((event: KeyboardEvent) => void) | undefined>();
  const scope: ViewScope = store.scopeOf();
  const target: ReadTarget = { workspace: api.workspace, repo: state.repo, scope };
  const readOnly = scope.kind !== 'checkout';
  const views = viewRepos(state);
  const multi = views.length > 1;
  const inFolder = state.repo === WORKSPACE && folderIsView(state);
  const openRepository = (repo: string): void => {
    if (!state.repos.some((r) => r.repo === repo)) { store.say(notListed(repo)); return; }
    store.setRepo(repo);
    api.announce(uiText('Viewing the repository {repo}.', { repo }));
  };

  useEffect(() => {
    const reload = (): void => { void store.refresh(); setReloadKey((n) => n + 1); };
    reloadListeners.add(reload);
    return () => { reloadListeners.delete(reload); };
  }, [store]);

  useEffect(() => {
    const focus = (): void => {
      if (!focusWanted) return;
      focusWanted = false;
      input.current?.focus();
      input.current?.select();
    };
    focusListeners.add(focus);
    focus();
    return () => { focusListeners.delete(focus); };
  }, []);

  // What is asked to be shown is shown in the tree, which a search stands in for.
  useEffect(() => {
    const show = (): void => { if (revealRequests.get()) setQuery(''); };
    show();
    return revealRequests.subscribe(show);
  }, []);

  const onSay = (message: string): void => store.say(message);
  const onSearchError = (error: unknown): void => {
    if (error instanceof FilesError && error.code === 'gone') store.fallBack(state.repo, describeError(error));
  };

  return (
    <div className="ex">
      <div className="ex-scope" title={readOnly ? uiText('{scopeName} is read-only', { scopeName: scopeName(scope, state.session) }) : uiText('Your checkout')}>
        <span className="ex-scope-name">{scopeName(scope, state.session)}</span>
        {readOnly && <Badge icon={Lock}>{uiText('Read-only')}</Badge>}
      </div>
      {multi && (
        <select className="ow-select ex-repo frame-input" aria-label={uiText("Repository")} value={state.repo} onChange={(event) => store.setRepo(event.target.value)}>
          {views.map((repo) => {
            const branch = state.repos.find((r) => r.repo === repo)?.branch;
            return <option key={repo} value={repo}>{repo === WORKSPACE ? (folderIsView(state) ? uiText('Workspace folder') : 'Workspace') : repo}{branch ? ` (${branch})` : ''}</option>;
          })}
        </select>
      )}
      {state.notice && (
        <div className="ex-notice" role="status">
          <span className="ex-notice-text">{state.notice}</span>
          <Button size="sm" variant="ghost" onClick={() => store.dismissNotice()}>{uiText('Dismiss')}</Button>
        </div>
      )}
      <div className="ex-search">
        <Icon icon={Search} size={16} />
        <input
          ref={input}
          type="search"
          className="frame-input"
          placeholder={mode === 'text' ? uiText('Search in files') : uiText('Go to file')}
          aria-label={mode === 'text' ? uiText('Search text in files') : uiText('Search file names')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Escape') setQuery(''); else resultKeys.current?.(event); }}
        />
        <IconButton
          icon={TextSearch}
          label={uiText('Search the text of files')}
          active={mode === 'text'}
          aria-pressed={mode === 'text'}
          onClick={() => setMode(mode === 'text' ? 'name' : 'text')}
        />
      </div>
      {query.trim()
        ? <Results api={api} target={target} query={query.trim()} mode={mode} onError={onSearchError} onSay={onSay} keys={resultKeys} />
        : <Tree api={api} target={target} session={state.session} onGone={(message) => store.fallBack(state.repo, message)} onSay={onSay} reloadKey={reloadKey} onRepository={inFolder ? openRepository : undefined} />}
    </div>
  );
}

export function register(api: FrameApi): Unregister {
  return all(
    api.registerSidebar({
      activity: 'explorer',
      id: 'files',
      title: uiText('Files'),
      actions: () => <IconButton icon={RefreshCw} label={uiText("Refresh the tree")} onClick={() => { for (const reload of reloadListeners) reload(); }} />,
      render: () => <ExplorerTree api={api} />,
    }),
    api.registerCommand({
      id: 'explorer.quickOpen',
      title: uiText('Go to file'),
      keys: 'Mod+P',
      run: () => { api.showActivity('explorer'); requestSearchFocus(); },
    }),
  );
}
