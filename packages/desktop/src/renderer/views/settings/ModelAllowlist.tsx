import { uiText } from '@ordewell/core/plan-utils';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { Check, ChevronDown, ChevronRight, CircleAlert, X } from 'lucide-react';
import type { DiscoveredModel } from '@ordewell/core';
import { typedRunnerModelId } from '@ordewell/core/plan-utils';
import './allowlist.css';

/** Ticking several models sends one write, this long after the last tick. */
export const ALLOWLIST_DEBOUNCE_MS = 500;

/** How many labels the collapsed summary names before "+N". */
const SUMMARY_NAMES = 2;

interface Row {
  id: string;
  /** The id as the row prints it: {@link shownId}. */
  shown: string;
  label: string;
  /** Allowed, but the runner's catalog no longer lists it. */
  unlisted: boolean;
}

const matches = (row: Row, query: string): boolean => {
  const needle = query.trim().toLowerCase();
  return !needle || row.label.toLowerCase().includes(needle) || row.id.toLowerCase().includes(needle);
};

/**
 * An id as a person reads it: a runner's own encoding of route and model
 * (DeepSeek Harness's JSON pair, `["openrouter","amazon/nova-micro-v1"]`) is
 * printed as the model it names, as every other runner's id is (#13 F3).
 */
const shownId = (id: string): string => {
  if (!id.startsWith('[')) return id;
  let pair: unknown;
  try { pair = JSON.parse(id); } catch { return id; }
  const model: unknown = Array.isArray(pair) ? pair[pair.length - 1] : undefined;
  return typeof model === 'string' && model ? model : id;
};

/** A runner that labels a model by its own id prints it once, not twice on one row. */
const repeatsLabel = (row: Row): boolean => row.shown === row.label || row.shown.split('/').pop() === row.label;

const distinguishingLength = (id: string, peers: readonly Row[]): number => {
  let length = id.includes('/') ? id.indexOf('/') + 1 : 1;
  for (const peer of peers) {
    if (peer.shown === id) continue;
    let at = 0;
    while (at < id.length && id[at] === peer.shown[at]) at++;
    length = Math.max(length, Math.min(id.length, at + 1));
  }
  return length;
};

/**
 * A runner's model allowlist (ADR-0003): the runner's full catalog with a
 * checkbox each, committed as one write once the ticking pauses or the picker
 * closes. An empty allowlist allows every model, so unticking the last one is
 * "All models" again, and `null` is how a write clears it. `models` is the
 * unfiltered catalog from `/api/models`; the allowlist only narrows what the
 * planner may assign, never the user's own picks.
 */
export function ModelAllowlist({ runnerId, runnerName, models, ids, disabled, error, onCommit }: {
  /** The runner's id, which an id typed by hand is joined to where the runner starts only `<id>:<model>`. */
  runnerId?: string;
  runnerName: string;
  models: readonly DiscoveredModel[];
  /** The allowlist the host holds. */
  ids: readonly string[] | undefined;
  disabled: boolean;
  /** Why the runner listed nothing, as core words it: a signed-out agent says how to sign in, which a refresh cannot fix. */
  error?: string;
  /** Resolves once the host has answered; a refused write leaves `ids` as it was. */
  onCommit(ids: string[] | null): Promise<void> | void;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  // Ticks not yet sent; `undefined` shows what the host holds.
  const [pending, setPending] = useState<string[] | undefined>(undefined);
  const [activeId, setActiveId] = useState<string | undefined>(undefined);
  const pendingRef = useRef<string[] | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const commitRef = useRef(onCommit);
  commitRef.current = onCommit;
  const toggleRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const searchId = useId();
  const hintId = useId();
  const optionPrefix = useId();

  const selected = pending ?? ids ?? [];
  const selectedSet = useMemo(() => new Set(selected), [selected]);

  const rows = useMemo((): Row[] => {
    const listed = new Set(models.map((model) => model.modelId));
    return [
      ...selected.filter((id) => !listed.has(id)).map((id): Row => ({ id, shown: shownId(id), label: shownId(id), unlisted: true })),
      ...models.map((model): Row => ({ id: model.modelId, shown: shownId(model.modelId), label: model.modelLabel || shownId(model.modelId), unlisted: false })),
    ];
  }, [models, selected]);
  const byLabel = useMemo(() => {
    const groups = new Map<string, Row[]>();
    for (const row of rows) groups.set(row.label, [...(groups.get(row.label) ?? []), row]);
    return groups;
  }, [rows]);
  const visible = useMemo(() => rows.filter((row) => matches(row, query)), [rows, query]);
  const active = visible.find((row) => row.id === activeId) ?? visible[0];

  const flush = useCallback((): void => {
    clearTimeout(timer.current);
    timer.current = undefined;
    const sent = pendingRef.current;
    if (!sent) return;
    // An empty list is how "no restriction" is written, as `null`.
    void Promise.resolve(commitRef.current(sent.length > 0 ? sent : null)).finally(() => {
      // Whatever the host answered stands: ticks made while it was answering stay shown.
      if (pendingRef.current === sent) {
        pendingRef.current = undefined;
        setPending(undefined);
      }
    });
  }, []);

  const change = (next: string[]): void => {
    pendingRef.current = next;
    setPending(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(flush, ALLOWLIST_DEBOUNCE_MS);
  };

  // An id typed in the search box is allowed as typed, listed or not: the allowlist binds what the planner writes, never what the user picks (#483).
  // A provider runner starts only <provider>:<model>, so a bare id is joined to the runner's own.
  const typedId = typedRunnerModelId(runnerId ?? '', query);
  const offerTyped = typedId !== '' && !rows.some((row) => row.id === typedId);
  const allowTyped = (): void => {
    if (!offerTyped || disabled) return;
    if (!selectedSet.has(typedId)) change([...selected, typedId]);
    setActiveId(typedId);
    setQuery('');
    searchRef.current?.focus();
  };

  const toggle = (id: string): void => {
    change(selectedSet.has(id) ? selected.filter((candidate) => candidate !== id) : [...selected, id]);
  };

  const allowAll = (): void => {
    pendingRef.current = [];
    setPending([]);
    flush();
  };

  const close = (): void => {
    flush();
    setOpen(false);
    toggleRef.current?.focus();
  };

  // What was ticked when this tab goes away is not lost.
  useEffect(() => () => { if (timer.current) flush(); }, [flush]);
  useEffect(() => { if (open) searchRef.current?.focus(); }, [open]);
  useEffect(() => {
    if (open && active) document.getElementById(`${optionPrefix}${active.id}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [open, active, optionPrefix]);

  const move = (to: number): void => {
    const row = visible[Math.max(0, Math.min(visible.length - 1, to))];
    if (row) setActiveId(row.id);
  };
  const onListKey = (event: KeyboardEvent<HTMLDivElement>): void => {
    const at = active ? visible.indexOf(active) : -1;
    if (event.key === 'ArrowDown') move(at + 1);
    else if (event.key === 'ArrowUp') {
      if (at <= 0) searchRef.current?.focus();
      else move(at - 1);
    } else if (event.key === 'Home') move(0);
    else if (event.key === 'End') move(visible.length - 1);
    else if (event.key === ' ' || event.key === 'Enter') {
      if (active) toggle(active.id);
    } else return;
    event.preventDefault();
  };
  const onPanelKey = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    close();
  };

  const names = selected.map((id) => {
    const row = rows.find((candidate) => candidate.id === id);
    return row && (byLabel.get(row.label)?.length ?? 0) < 2 ? row.label : shownId(id);
  });
  const summary = selected.length === 0
    ? uiText('All models')
    : `${selected.length} of ${rows.length} models: ${names.slice(0, SUMMARY_NAMES).join(', ')}${names.length > SUMMARY_NAMES ? `, +${names.length - SUMMARY_NAMES}` : ''}`;
  const count = selected.length === 0 ? uiText('All {length} allowed', { length: rows.length }) : uiText('{length} of {length2} allowed', { length: selected.length, length2: rows.length });

  return (
    <div className="allowlist">
      <span className="settings-label">{runnerName} {uiText('models')}</span>
      <div className="allowlist-summary">
        <span className="allowlist-summary-text" title={summary}>{summary}</span>
        <button
          ref={toggleRef}
          type="button"
          className="allowlist-toggle"
          aria-expanded={open}
          aria-controls={panelId}
          aria-label={`${open ? uiText('Done editing') : uiText('Edit')} ${runnerName} models`}
          disabled={disabled}
          onClick={() => { if (open) close(); else setOpen(true); }}
        >
          {open ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
          {open ? uiText('Done') : uiText('Edit')}
        </button>
      </div>
      {open && (
        <div id={panelId} className="allowlist-panel" role="group" aria-label={uiText('{runnerName} model allowlist', { runnerName })} onKeyDown={onPanelKey}>
          <div className="allowlist-search">
            <input
              ref={searchRef}
              id={searchId}
              type="search"
              role="searchbox"
              aria-label={uiText('Search {runnerName} models', { runnerName })}
              placeholder={uiText("Search by name or id")}
              value={query}
              disabled={disabled}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'ArrowDown') { event.preventDefault(); listRef.current?.focus(); }
                else if (event.key === 'Enter' && offerTyped) { event.preventDefault(); allowTyped(); }
              }}
            />
            {query && (
              <button type="button" className="allowlist-clear" aria-label={uiText("Clear search")} onClick={() => { setQuery(''); searchRef.current?.focus(); }}>
                <X size={14} aria-hidden="true" />
              </button>
            )}
          </div>
          <div className="allowlist-bar">
            <span className="allowlist-count" role="status">{count}</span>
            <button type="button" className="allowlist-all" disabled={disabled || selected.length === 0} onClick={allowAll}>{uiText('Allow all models')}</button>
          </div>
          {offerTyped && (
            <button type="button" className="allowlist-typed" disabled={disabled} aria-label={uiText('Allow model "{typedId}"', { typedId })}
              title={uiText('Allow this id: the runner checks it when a task starts')} onClick={allowTyped}>{uiText('Allow “{typedId}”', { typedId: typedId })}</button>
          )}
          {visible.length === 0 ? (
            <p className={`settings-hint allowlist-empty${rows.length === 0 && error ? ' allowlist-error' : ''}`}>
              {rows.length === 0 && error && <CircleAlert size={16} aria-hidden="true" />}
              <span>
                {rows.length === 0
                  ? (error ?? uiText('{runnerName} lists no models.', { runnerName }))
                  : uiText('No model matches “{trim}”.', { trim: query.trim() })}
              </span>
              {rows.length === 0 && !error && <span>{uiText('Type a model id above to allow one.')}</span>}
            </p>
          ) : (
            <div
              ref={listRef}
              className="allowlist-list"
              role="listbox"
              aria-multiselectable="true"
              aria-label={uiText('{runnerName} models', { runnerName })}
              aria-describedby={hintId}
              aria-activedescendant={active ? `${optionPrefix}${active.id}` : undefined}
              aria-disabled={disabled}
              tabIndex={disabled ? -1 : 0}
              onKeyDown={onListKey}
            >
              {visible.map((row) => {
                const on = selectedSet.has(row.id);
                const peers = byLabel.get(row.label) ?? [];
                const ambiguous = peers.length > 1;
                const prefixLength = ambiguous ? distinguishingLength(row.shown, peers) : 0;
                return (
                  <div
                    key={row.id}
                    id={`${optionPrefix}${row.id}`}
                    role="option"
                    aria-selected={on}
                    className={`allowlist-option${row === active ? ' is-active' : ''}`}
                    onMouseDown={(event) => { event.preventDefault(); listRef.current?.focus(); }}
                    onClick={() => { if (disabled) return; setActiveId(row.id); toggle(row.id); }}
                  >
                    <span className={`allowlist-box${on ? ' on' : ''}`} aria-hidden="true">{on && <Check size={12} />}</span>
                    <span className="allowlist-name">
                      {!(ambiguous && row.shown === row.label) && <span className="allowlist-label">{row.label}</span>}
                      {(ambiguous || !repeatsLabel(row)) && <code className={`allowlist-id${ambiguous ? ' is-ambiguous' : ''}${ambiguous && row.shown === row.label ? ' allowlist-label' : ''}`} title={row.id}><span className="allowlist-id-prefix">{row.shown.slice(0, prefixLength)}</span><span className="allowlist-id-rest">{row.shown.slice(prefixLength)}</span></code>}
                    </span>
                    {row.unlisted && <span className="allowlist-unlisted">{uiText('Not listed by this runner')}</span>}
                  </div>
                );
              })}
            </div>
          )}
          <p id={hintId} className="settings-hint">{uiText('Untick every model to allow all of them. The planner may only assign ticked models; a planner pick off the allowlist is replaced by the first model ticked.')}</p>
        </div>
      )}
    </div>
  );
}
