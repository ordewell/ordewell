import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import type { ChildPlanEntry, RunTask } from '@ordewell/core';
import { childNames } from '@ordewell/ui';
import { StatusIndicator, useRunnerName } from '@ordewell/ui/design';
import type { FrameApi } from '../../frame/api';
import type { DaemonHost } from '../../session/DaemonHost';
import { useTaskSelection } from '../../session/selection';
import { useSession } from '../../session/useSession';
import { signedOutByRunner, signInMessage } from '../../signIn';
import { currentPlanList } from '../plan/currentPlanList';
import { routeEdges, type Box } from './edgeRoutes';
import { graphNodes, graphTasks, planShape, type GraphNode, type PlanShape } from './graphModel';
import type { NavKey } from './graphNav';
import { NodeMenu, type MenuAnchor } from './NodeMenu';
import { nodeCommands, type NodeCommandId } from './nodeCommands';
import { NowCard } from './NowCard';
import { beside, layoutNow, pieceLabel, reach, type LayoutItem, type NowLayout } from './nowLayout';
import { peekOf } from './peek';
import { TaskFocus } from './TaskFocus';
import { TaskPicker } from './TaskPicker';
import { CardActionsContext, type CardActions } from './TaskCard';
import { useArrangement } from './useArrangement';

const PEEK_DELAY_MS = 350;
const SYSTEM_COMMANDS = { stop: 'cancel', retry: 'retry', skip: 'skip' } as const;
const NOBODY: ReadonlySet<string> = new Set();

export interface PlanGraphProps {
  host: DaemonHost;
  api: FrameApi;
  /** The plan has a dependency loop, so no order exists: the tab falls back to the List and says why. */
  onCannotDraw(reason: string): void;
}

type MenuState =
  | { kind: 'commands'; id: string; at: MenuAnchor | 'node' }
  /** ← or → from a task with several lines on that side: which one to follow is the user's to say. */
  | { kind: 'choose'; id: string; at: 'node'; ids: string[]; toward: 'dependencies' | 'dependents' }
  /** A retried task leaves the plan of each attempt: which one to open is the user's to say. */
  | { kind: 'subplanners'; id: string; at: 'node'; plans: readonly ChildPlanEntry[] };

interface PickerState { label: string; tasks: readonly RunTask[]; at: DOMRect; from: string | null }

/** Reads the shape again only when who waits for whom changed, so a status tick keeps the last one, and the layout with it. */
function useShape(tasks: readonly RunTask[]): ReturnType<typeof planShape> {
  const last = useRef<PlanShape>();
  return useMemo(() => {
    const read = planShape(tasks);
    if (!read.ok) return read;
    if (last.current?.key !== read.shape.key) last.current = read.shape;
    return { ok: true, shape: last.current! };
  }, [tasks]);
}

/**
 * The plan as rows of work (design W5): what needs the person, what runs and
 * what comes next, with everything over in counted pieces. Where a card is, is
 * `layoutNow`'s, which reads no status, so nothing moves while a run goes on.
 * The structure is not editable here: every control is a command on a task,
 * run through the same host messages the List's buttons post.
 */
export function PlanGraph({ host, api, onCannotDraw }: PlanGraphProps): JSX.Element {
  const { state, children, sessionId } = useSession(host);
  const selection = useTaskSelection(host);
  const root = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);

  const [whole, setWhole] = useState(false);
  const [active, setActive] = useState<string | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const [pinned, setPinned] = useState<string | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [picker, setPicker] = useState<PickerState | null>(null);

  const list = currentPlanList(host);
  const tasks = useMemo(() => graphTasks(state.plan, state.run), [state.plan, state.run]);
  const byId = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  const read = useShape(tasks);
  const shape = read.ok ? read.shape : null;

  // --- The arrangement, and what the run says that it does not know yet.
  const anchor = useRef<{ key: string; top: number } | null>(null);
  const drawn = useRef<NowLayout | null>(null);
  const holdPlace = useCallback(() => {
    const at = scroller.current?.scrollTop ?? 0;
    const row = drawn.current?.rows.find(({ top, height }) => top + height > at);
    anchor.current = row && at > 0 ? { key: row.key, top: row.top } : null;
  }, []);
  const arrangement = useArrangement(list, sessionId, state.run.tasks.length > 0, holdPlace);
  const standing = useMemo(() => {
    const over = new Set<string>();
    const live = new Set<string>();
    for (const { id, rows } of list?.groups ?? []) for (const { task } of rows) if (id === 'done') over.add(task.id); else if (id !== 'next') live.add(task.id);
    return { over, live };
  }, [list]);
  // A task that comes to the plan already over is folded at once: nobody saw it as a card.
  const arrivedOver = [...standing.over].filter((id) => !arrangement.rank.has(id)).join('\n');
  const placed = useMemo(() => {
    if (!shape) return null;
    const late = arrivedOver ? arrivedOver.split('\n') : [];
    return layoutNow(shape, late.length > 0 ? { ...arrangement, over: new Set([...arrangement.over, ...late]) } : arrangement, { whole });
  }, [shape, arrangement, arrivedOver, whole]);
  const surfaced = useMemo(() => {
    if (!placed) return '';
    const cards = new Set(placed.cards);
    return [...byId.keys()].filter((id) => !cards.has(id) && (standing.live.has(id) || (arrangement.over.has(id) && !standing.over.has(id)))).join('\n');
  }, [placed, byId, standing, arrangement]);
  const layout = useMemo(() => (placed && shape && surfaced ? layoutNow(shape, arrangement, { whole, surfaced: surfaced.split('\n') }) : placed), [placed, shape, arrangement, whole, surfaced]);
  drawn.current = layout;
  useLayoutEffect(() => {
    const held = anchor.current;
    anchor.current = null;
    const row = held && layout?.rows.find(({ key }) => key === held.key);
    if (row && scroller.current) scroller.current.scrollTop += row.top - held.top;
  }, [layout]);

  // --- What the cards say.
  const handoffPending = !!state.run.handoff || (state.run.runMerge?.landed.length ?? 0) > 0;
  const signInByRunner = useMemo(() => signedOutByRunner(state.planner.backends), [state.planner.backends]);
  const nameOfRunner = useRunnerName();
  const cardIds = layout?.cards;
  const nodes = useMemo(() => new Map<string, GraphNode>(!shape || !cardIds ? [] : graphNodes(tasks, shape, cardIds, {
    expanded: NOBODY, executing: false, handoffPending, modesByRunner: state.modesByRunner, signInByRunner, nameOfRunner,
  }).map((node) => [node.id, node])), [tasks, shape, cardIds, handoffPending, state.modesByRunner, signInByRunner, nameOfRunner]);

  /** Each delegated task's child plans, from the tree. */
  const plansOf = useMemo(() => {
    const plans = new Map<string, ChildPlanEntry[]>();
    for (const entry of children) if (entry.parent === sessionId && entry.taskId) plans.set(entry.taskId, [...plans.get(entry.taskId) ?? [], entry]);
    return plans;
  }, [children, sessionId]);

  const reason = read.ok ? null : read.reason;
  useEffect(() => { if (reason) onCannotDraw(reason); }, [reason, onCannotDraw]);

  // The whole plan is wider than the window: it opens at the first thing that happens, not at its oldest stage.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !layout) return;
    const live = whole ? layout.rows.flatMap(({ items: all }) => all.filter(({ ids }) => ids.some((id) => arrangement.live.has(id))).map(({ column }) => column)) : [];
    const first = live.length > 0 ? Math.min(...live) : 0;
    // From the start where that shows it already, else with the stage before it, so its folded work is in view.
    el.scrollLeft = first > 0 && layout.columns[first + 1]!.right > el.clientWidth ? layout.columns[first]!.left - 16 : 0;
    el.scrollTop = 0;
    // Only as the picture is chosen: what comes after is the person's own scrolling.
  }, [whole, sessionId, !!layout]);

  // --- Selection: made while the graph is open it steps the rest back; one it opened with is only marked.
  const selectedId = selection.taskId && byId.has(selection.taskId) ? selection.taskId : null;
  const opened = useRef(selection.taskId);
  const chosen = useRef(false);
  if (selection.taskId !== opened.current) chosen.current = true;
  const focusId = chosen.current || active === selectedId ? selectedId : null;
  const related = useMemo(() => (focusId && shape ? new Set([focusId, ...reach(focusId, shape.dependsOn), ...reach(focusId, shape.dependents)]) : null), [focusId, shape]);
  const near = useMemo(() => {
    const unfinishedFirst = (ids: readonly string[]): RunTask[] => ids.map((id) => byId.get(id)!)
      .sort((a, b) => Number(standing.over.has(a.id)) - Number(standing.over.has(b.id)) || (standing.over.has(a.id) ? b.order - a.order : a.order - b.order));
    return focusId && shape ? { task: byId.get(focusId)!, before: unfinishedFirst(shape.dependsOn.get(focusId) ?? []), after: unfinishedFirst(shape.dependents.get(focusId) ?? []) } : null;
  }, [focusId, shape, byId, standing]);

  // --- Focus and reveal.
  const items = useMemo(() => new Map((layout?.rows ?? []).flatMap((row) => row.items.map((item) => [item.id, { row, item }] as const))), [layout]);
  const tabbableId = [active, selectedId, layout?.cards[0]].find((id) => id && items.has(id)) ?? null;
  const faceOf = (id: string): HTMLElement | null => root.current?.querySelector<HTMLElement>(`[data-item="${CSS.escape(id)}"]`) ?? null;
  const pendingFocus = useRef<string | null>(null);
  useEffect(() => {
    const face = pendingFocus.current ? faceOf(pendingFocus.current) : null;
    if (face) { pendingFocus.current = null; face.focus({ preventScroll: true }); }
  });
  const goTo = (id: string): void => {
    const at = items.get(id);
    const el = scroller.current;
    if (at && el) {
      const { row, item } = at;
      const [x, y] = [item.x, row.top + item.y];
      const head = whole ? 60 : 0;
      const left = x < el.scrollLeft + 16 ? x - 16 : Math.max(el.scrollLeft, x + item.width + 16 - el.clientWidth);
      const top = y < el.scrollTop + head ? y - head - 12 : Math.max(el.scrollTop, y + item.height + 12 - el.clientHeight);
      el.scrollLeft = Math.max(0, left);
      el.scrollTop = Math.max(0, top);
    }
    setActive(id);
    pendingFocus.current = id;
  };

  // One hover peek's timer, kept across renders: one closed over a render's own actions was never the one a leave cleared.
  const peekTimer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(peekTimer.current), []);

  const impl = {
    // A click or Enter shows the task in the plan list; only Open chat opens a tab.
    select(id: string) { setActive(id); host.revealTask(id); },
    open(id: string) { impl.select(id); },
    openChat(id: string) { selection.onChange(id); host.openTask(id, 'chat'); },
    toggleFold() { /* Subtasks are in the List, which a click opens at this task. */ },
    openSubplanner(id: string) {
      const plans = plansOf.get(id) ?? [];
      if (plans.length > 1) setMenu({ kind: 'subplanners', id, at: 'node', plans });
      else if (plans[0]) void host.handle({ type: 'openChild', childId: plans[0].sessionId });
    },
    togglePeek(id: string) { setPinned((prev) => (prev === id ? null : id)); },
    hover(id: string | null) {
      clearTimeout(peekTimer.current);
      if (id === null) setHovered(null);
      else peekTimer.current = setTimeout(() => setHovered(id), PEEK_DELAY_MS);
    },
    move(id: string, key: NavKey) {
      if (!layout) return;
      if (key !== 'ArrowLeft' && key !== 'ArrowRight') {
        const to = beside(layout, id, key);
        if (to) goTo(to);
        return;
      }
      const links = items.get(id)?.row.links ?? [];
      const ids = key === 'ArrowLeft' ? links.filter(({ target }) => target === id).map(({ source }) => source) : links.filter(({ source }) => source === id).map(({ target }) => target);
      if (ids.length === 1) goTo(ids[0]!);
      else if (ids.length > 1) setMenu({ kind: 'choose', id, at: 'node', ids, toward: key === 'ArrowLeft' ? 'dependencies' : 'dependents' });
    },
    menu(id: string, at: MenuAnchor | 'node') { setMenu({ kind: 'commands', id, at }); },
    closePeek() { setPinned(null); setHovered(null); },
  };
  // Stable forwarders: the cards are memoized, and a changing actions object would re-render all of them.
  const latest = useRef(impl);
  latest.current = impl;
  const actions = useMemo<CardActions>(() => ({
    select: (id) => latest.current.select(id), open: (id) => latest.current.open(id), openChat: (id) => latest.current.openChat(id),
    toggleFold: () => latest.current.toggleFold(), openSubplanner: (id) => latest.current.openSubplanner(id),
    togglePeek: (id) => latest.current.togglePeek(id), hover: (id) => latest.current.hover(id), move: (id, key) => latest.current.move(id, key),
    menu: (id, at) => latest.current.menu(id, at), closePeek: () => latest.current.closePeek(),
  }), []);

  // --- Menus: a task's commands, or the choice of which line to follow.
  const menuNode = menu ? nodes.get(menu.id) : undefined;
  const nameOf = (id: string): string => {
    const task = byId.get(id);
    const item = items.get(id)?.item;
    return task ? `#${task.order} ${task.title}` : item ? pieceLabel(item) : id;
  };
  const menuCommands: readonly { id: string; label: string }[] = !menu ? []
    : menu.kind === 'choose' ? menu.ids.map((id) => ({ id, label: nameOf(id) }))
      : !menuNode ? []
        : menu.kind === 'commands' ? nodeCommands(menuNode, false, plansOf.has(menuNode.id)).filter(({ id }) => id !== 'fold')
          : childNames(menu.plans, menuNode.task).map((label, i) => ({ id: menu.plans[i]!.sessionId, label }));
  const menuAt = useMemo<MenuAnchor | null>(() => {
    if (!menu) return null;
    if (menu.at !== 'node') return menu.at;
    const rect = faceOf(menu.id)?.getBoundingClientRect();
    return rect ? { x: rect.left + 24, y: rect.bottom - 8 } : { x: 0, y: 0 };
  }, [menu]);
  const closeMenu = (): void => { if (menu) pendingFocus.current = menu.id; setMenu(null); };

  const pick = (command: string): void => {
    if (!menu) return;
    if (menu.kind === 'choose') { setMenu(null); goTo(command); return; }
    if (!menuNode) return;
    if (menu.kind === 'subplanners') { closeMenu(); void host.handle({ type: 'openChild', childId: command }); return; }
    const ref = `#${menuNode.orderLabel}`;
    // Closed only where a second menu does not take its place, and the focus with it.
    if (command !== 'subplanner' || (plansOf.get(menuNode.id)?.length ?? 0) < 2) closeMenu();
    switch (command as NodeCommandId) {
      case 'login':
        if (menuNode.signIn) void host.handle(signInMessage(menuNode.signIn));
        api.announce(`Signing in to ${menuNode.signIn?.label ?? 'the agent'} for ${ref}`);
        return;
      case 'subplanner': impl.openSubplanner(menuNode.id); return;
      case 'message': impl.openChat(menuNode.id); return;
      case 'stop':
      case 'retry':
      case 'skip': {
        const id = command as 'stop' | 'retry' | 'skip';
        void host.handle({ type: 'sendSystemCommand', command: SYSTEM_COMMANDS[id], taskId: menuNode.id });
        api.announce(`${id === 'stop' ? 'Stop' : id === 'retry' ? 'Retry' : 'Skip'} asked for ${ref}`);
        return;
      }
      case 'diff':
        // A diff tab is one file's: the task's whole change is its tab's Changes view.
        selection.onChange(menuNode.id);
        host.openTask(menuNode.id, 'changes');
        return;
      case 'fold': return;
    }
  };

  const openPicker = (label: string, ids: readonly string[], at: DOMRect, from: string | null): void => {
    setPicker({ label, tasks: ids.flatMap((id) => byId.get(id) ?? []), at, from });
  };
  const closePicker = useCallback((): void => {
    setPicker((was) => { if (was?.from) pendingFocus.current = was.from; return null; });
  }, []);
  const letGo = (): void => { setActive(selectedId); selection.onChange(null); };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') return;
    if (pinned || hovered) { event.stopPropagation(); impl.closePeek(); } else if (focusId) { event.stopPropagation(); letGo(); }
  };
  const onBackgroundClick = (event: MouseEvent): void => {
    if ((event.target as HTMLElement).closest('.now-card, .now-piece, button')) return;
    impl.closePeek();
    setMenu(null);
    if (focusId) letGo();
  };

  // --- The lines, once for each layout: they start and end on cards whose places are known, so nothing is measured.
  const paths = useMemo(() => new Map((layout?.rows ?? []).map((row) => {
    const boxes = new Map<string, Box>(row.items.map((item) => [item.id, item]));
    const columns = layout!.columns.map((column, i) => ({ ...column, ids: row.items.filter((item) => item.column + 1 === i).map(({ id }) => id) }));
    return [row.key, routeEdges(boxes, columns, row.links)] as const;
  })), [layout]);

  if (!read.ok) return <p className="plan-graph-note" role="alert">{read.reason}</p>;
  if (!layout) return <div className="plan-graph" />;

  // A pointer passing by opens it only where there is live output to read; Space always does.
  const peekId = pinned ?? (hovered && hovered !== selectedId && standing.live.has(hovered) && state.taskOutput[hovered]?.trim() ? hovered : null);
  const done = list?.groups.find(({ id }) => id === 'done')?.rows ?? [];
  const isAside = (item: LayoutItem): boolean => !!related && !item.ids.some((id) => related.has(id));
  const piece = (item: LayoutItem): JSX.Element => (
    <div key={item.id} className="now-piece" role="gridcell" data-kind={item.kind} data-aside={isAside(item) || undefined} style={{ left: item.x, top: item.y, width: item.width, height: item.height }}>
      <button
        type="button"
        data-item={item.id}
        tabIndex={item.id === tabbableId ? 0 : -1}
        aria-haspopup="dialog"
        onClick={(event) => openPicker(pieceLabel(item), item.ids, event.currentTarget.getBoundingClientRect(), item.id)}
        onKeyDown={(event) => { if (/^(Arrow|Home$|End$)/.test(event.key)) { event.preventDefault(); impl.move(item.id, event.key as NavKey); } }}
      >
        {pieceLabel(item)}
      </button>
    </div>
  );

  return (
    <div className="plan-graph" ref={root} onKeyDown={onKeyDown}>
      <div className="plan-graph-strip" role="toolbar" aria-label="Graph controls">
        <div className="graph-switch" role="group" aria-label="Show">
          {[false, true].map((all) => <button key={String(all)} type="button" aria-pressed={whole === all} onClick={() => setWhole(all)}>{all ? 'Whole plan' : 'Now'}</button>)}
        </div>
        <span className="graph-strip-spacer" />
        {done.length > 0 && (
          <button type="button" className="graph-done" data-item="done" aria-haspopup="dialog" onClick={(event) => openPicker('Done', done.map(({ task }) => task.id), event.currentTarget.getBoundingClientRect(), 'done')}>
            <StatusIndicator status="passed" size={12} />{done.length} done
          </button>
        )}
      </div>
      <div className="plan-graph-scroller" ref={scroller} role="grid" aria-label="Plan graph" onClick={onBackgroundClick}>
        <div className="now-canvas" style={{ width: layout.width, height: layout.height }}>
          {layout.stages.length > 0 && (
            <div className="now-stages" role="row" aria-label="Stages">
              {layout.stages.map(({ stage, left, width, done: over }) => (
                <div key={stage} role="columnheader" className="now-stage" style={{ left, width }}>
                  <span>Stage {stage}</span>
                  {over.length > 0 && (
                    <button type="button" data-item={`stage:${stage}`} aria-label={`Stage ${stage}: ${over.length} done`} aria-haspopup="dialog" onClick={(event) => openPicker(`Stage ${stage}`, over, event.currentTarget.getBoundingClientRect(), `stage:${stage}`)}>
                      {over.length} done
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
          {layout.rows.length === 0 && <p className="now-empty">{done.length > 0 ? 'All done.' : 'No tasks yet.'}</p>}
          <CardActionsContext.Provider value={actions}>
            {layout.rows.map((row) => (
              <div key={row.key} role="row" className="now-row" style={{ top: row.top, height: row.height }}>
                <svg className="graph-edges" aria-hidden="true">
                  {row.links.map((link) => {
                    const from = items.get(link.source)!.item;
                    const to = items.get(link.target)!.item;
                    const tone = !related ? undefined : isAside(from) || isAside(to) ? 'faint' : 'related';
                    return <path key={link.id} className="graph-edge" d={paths.get(row.key)?.get(link.id)} data-tone={tone} />;
                  })}
                </svg>
                {row.items.map((item) => {
                  const node = item.kind === 'card' ? nodes.get(item.id) : undefined;
                  if (!node) return item.kind === 'card' || item.ids.length === 0 ? null : piece(item);
                  return (
                    <NowCard
                      key={item.id} node={node} item={item} over={standing.over.has(item.id)}
                      selected={item.id === selectedId} aside={isAside(item)} subplanner={plansOf.has(item.id)} tabbable={item.id === tabbableId}
                      peek={item.id === peekId ? peekOf(node, state.taskOutput[item.id]) : null}
                    />
                  );
                })}
              </div>
            ))}
          </CardActionsContext.Provider>
        </div>
      </div>
      {near && (
        <TaskFocus
          task={near.task} before={near.before} after={near.after} onPick={(id) => { impl.select(id); if (items.has(id)) goTo(id); }}
          onAll={(label, all, at) => setPicker({ label, tasks: all, at, from: null })} onClose={letGo}
        />
      )}
      {picker && <TaskPicker label={picker.label} tasks={picker.tasks} at={picker.at} onClose={closePicker} onPick={(id) => { setPicker(null); impl.select(id); if (items.has(id)) goTo(id); }} />}
      {menu && menuAt && menuCommands.length > 0 && (
        <NodeMenu
          key={menu.kind}
          commands={menuCommands}
          at={menuAt}
          label={menu.kind === 'commands' ? `Commands for ${nameOf(menu.id)}` : menu.kind === 'subplanners' ? `Subplanners of ${nameOf(menu.id)}` : `${menu.toward === 'dependencies' ? 'Dependencies' : 'Dependents'} of #${byId.get(menu.id)?.order ?? ''}`}
          onPick={pick}
          onClose={closeMenu}
        />
      )}
    </div>
  );
}
