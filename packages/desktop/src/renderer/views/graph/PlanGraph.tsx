import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import type { ChildPlanEntry, RunTask } from '@ordewell/core';
import { childNames } from '@ordewell/ui';
import { StatusIndicator, useRunnerName, type StatusId } from '@ordewell/ui/design';
import type { FrameApi } from '../../frame/api';
import type { DaemonHost } from '../../session/DaemonHost';
import { useTaskSelection } from '../../session/selection';
import { useSession } from '../../session/useSession';
import { signedOutByRunner, signInMessage } from '../../signIn';
import { currentPlanList } from '../plan/currentPlanList';
import { routeEdges, type Box } from './edgeRoutes';
import { HEAD_HEIGHT, NAV_KEYS, navigate, nextLayout, pieceLabel, pieceMeaning, pieceNow, reach, stageId, type Arrangement, type GraphLayout, type LayoutItem, type NavKey } from './graphLayout';
import { graphLooks } from './graphLooks';
import { graphNodes, graphTasks, planShape, statusOfTask, type GraphNode, type PlanShape } from './graphModel';
import { NodeMenu, type MenuAnchor } from './NodeMenu';
import { nodeCommands, type NodeCommandId } from './nodeCommands';
import { peekOf } from './peek';
import { CardActionsContext, TaskCard, type CardActions } from './TaskCard';
import { TaskFocus } from './TaskFocus';
import { TaskPicker } from './TaskPicker';
import { useArrangement } from './useArrangement';

const PEEK_DELAY_MS = 350;
const SYSTEM_COMMANDS = { stop: 'cancel', retry: 'retry', skip: 'skip' } as const;

export interface PlanGraphProps {
  host: DaemonHost;
  api: FrameApi;
  /** The plan has a dependency loop, so no order exists: the tab falls back to the List and says why. */
  /** Answers with what takes it back, once the plan can be drawn or the graph is gone. */
  onCannotDraw(reason: string): () => void;
}

type MenuState =
  | { kind: 'commands'; id: string; at: MenuAnchor | 'node' }
  /** ← or → from a task with several lines on that side: which one to follow is the user's to say. */
  | { kind: 'choose'; id: string; at: 'node'; ids: string[]; toward: 'dependencies' | 'dependents' }
  /** A retried task leaves the plan of each attempt: which one to open is the user's to say. */
  | { kind: 'subplanners'; id: string; at: 'node'; plans: readonly ChildPlanEntry[] };

/** What was drawn last, and by which arrangement: a picture is gone on with only under the same one. */
interface Drawn { held: Arrangement; arrangement: Arrangement; whole: boolean; shape: PlanShape; layout: GraphLayout; cards: ReadonlySet<string> }

/** The card nearest the top of what is in view, of those `still` drawn. */
function firstInView({ rows }: GraphLayout, { left, top }: { left: number; top: number }, still?: ReadonlyMap<string, unknown>): LayoutItem | undefined {
  return rows.flatMap(({ items }) => items).filter(({ id, kind, x, y, width, height }) => kind === 'card' && x + width > left && y + height > top && (still?.has(id) ?? true)).sort((a, b) => a.y - b.y || a.x - b.x)[0];
}

interface PickerState { label: string; ids: readonly string[]; at: DOMRect; from: string | null }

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
 * `layoutGraph`'s, which reads no status, so nothing moves while a run goes on.
 * The structure is not editable here: every control is a command on a task,
 * run through the same host messages the List's buttons post.
 */
export function PlanGraph(props: PlanGraphProps): JSX.Element {
  // One for each session: what is chosen, open and in view in one is nothing to another.
  const { sessionId } = useSession(props.host);
  return <SessionGraph key={sessionId} {...props} />;
}

function SessionGraph({ host, api, onCannotDraw }: PlanGraphProps): JSX.Element {
  const { state, children, sessionId } = useSession(host);
  const selection = useTaskSelection(host);
  const root = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);

  const [whole, setWhole] = useState(() => graphLooks(host).get(sessionId)?.whole ?? false);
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
  const drawn = useRef<Drawn | null>(null);
  const { arrangement: held, turn } = useArrangement(list, state.run.tasks.length > 0);
  const standing = useMemo(() => {
    const over = new Set<string>();
    const live = new Set<string>();
    const asks = new Set<string>();
    for (const { id, rows } of list?.groups ?? []) {
      for (const { task } of rows) {
        if (id === 'done') over.add(task.id); else if (id !== 'next') live.add(task.id);
        if (id === 'needs-you') asks.add(task.id);
      }
    }
    return { over, live, asks };
  }, [list]);
  const before = drawn.current?.held === held && drawn.current.whole === whole ? drawn.current : null;
  // A task that has no card and is over is folded at once: nobody saw it as one.
  const foldedOver = [...standing.over].filter((id) => !held.over.has(id) && !before?.cards.has(id)).join('\n');
  const arrangement = useMemo(() => (foldedOver ? { ...held, over: new Set([...held.over, ...foldedOver.split('\n')]) } : held), [held, foldedOver]);
  // A task in a count that no longer says how it stands: it runs or asks, or was over and is not.
  const news = [...byId.keys()].filter((id) => !before?.cards.has(id) && (standing.live.has(id) || (arrangement.over.has(id) && !standing.over.has(id)))).join('\n');
  const layout = useMemo(() => {
    if (!shape) return null;
    if (before && !news && before.shape === shape && before.arrangement === arrangement) return before.layout;
    return nextLayout(before?.layout ?? null, shape, arrangement, { whole, news: new Set(news ? news.split('\n') : []) });
  }, [shape, arrangement, whole, news]);

  // --- What the cards say.
  const handoffPending = !!state.run.handoff || (state.run.runMerge?.landed.length ?? 0) > 0;
  const statusOf = (task: RunTask): StatusId => statusOfTask(task, handoffPending).id;
  const signInByRunner = useMemo(() => signedOutByRunner(state.planner.backends), [state.planner.backends]);
  const nameOfRunner = useRunnerName();
  const cardIds = layout?.cards;
  const nodes = useMemo(() => new Map<string, GraphNode>(!shape || !cardIds ? [] : graphNodes(tasks, shape, cardIds, {
    handoffPending, modesByRunner: state.modesByRunner, signInByRunner, nameOfRunner,
  }).map((node) => [node.id, node])), [tasks, shape, cardIds, handoffPending, state.modesByRunner, signInByRunner, nameOfRunner]);

  /** Each delegated task's child plans, from the tree. */
  const plansOf = useMemo(() => {
    const plans = new Map<string, ChildPlanEntry[]>();
    for (const entry of children) if (entry.parent === sessionId && entry.taskId) plans.set(entry.taskId, [...plans.get(entry.taskId) ?? [], entry]);
    return plans;
  }, [children, sessionId]);

  const reason = read.ok ? null : read.reason;
  useEffect(() => (reason ? onCannotDraw(reason) : undefined), [reason, onCannotDraw]);

  // It opens where it was left, else at the present work: the whole plan is wider than the window, and its oldest stage is no news.
  const scrolled = useRef({ left: 0, top: 0 });
  const ready = !!layout && layout.rows.length > 0;
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !layout || !ready) return undefined;
    const looks = graphLooks(host);
    const last = looks.get(sessionId);
    const at = last?.whole === whole ? last.at : null;
    const card = at && layout.rows.flatMap((row) => row.items).find(({ id }) => id === at.id);
    const live = whole ? layout.rows.flatMap(({ items: all }) => all.filter(({ ids }) => ids.some((id) => arrangement.live.has(id))).map(({ column }) => column)) : [];
    const first = live.length > 0 ? Math.min(...live) : 0;
    // From the start where that shows it already, else with the stage before it, so its folded work is in view.
    const start = { left: first > 0 && layout.columns[first + 1]!.right > el.clientWidth ? layout.columns[first]!.left - 16 : 0, top: 0 };
    const to = card ? { left: Math.max(0, card.x - at.left), top: Math.max(0, card.y - at.top) } : start;
    el.scrollLeft = to.left;
    el.scrollTop = to.top;
    scrolled.current = to;
    // Said at once: moved to the other pane it is drawn there before it is gone here.
    looks.set(sessionId, { whole, at: null });
    return () => {
      const { left, top } = scrolled.current;
      const seen = left === start.left && top === start.top ? undefined : drawn.current && firstInView(drawn.current.layout, scrolled.current);
      looks.set(sessionId, { whole, at: seen ? { id: seen.id, left: seen.x - left, top: seen.y - top } : null });
    };
    // Only as the picture is chosen: what comes after is the person's own scrolling.
  }, [whole, ready]);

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
  const items = useMemo(() => new Map((layout?.rows ?? []).flatMap((row) => row.items.map((item) => [item.id, item] as const))), [layout]);
  const tabbableId = [active, selectedId, layout?.cards[0]].find((id) => id && (items.has(id) || layout?.stages.some(({ stage }) => stageId(stage) === id))) ?? null;
  const faceOf = (id: string): HTMLElement | null => root.current?.querySelector<HTMLElement>(`[data-item="${CSS.escape(id)}"]`) ?? null;
  const pendingFocus = useRef<string | null>(null);
  useEffect(() => {
    const face = pendingFocus.current ? faceOf(pendingFocus.current) : null;
    if (face) { pendingFocus.current = null; face.focus({ preventScroll: true }); }
  });
  /** Scrolls no further than it takes for all of an item to be seen. */
  const show = (id: string): void => {
    const item = items.get(id);
    const el = scroller.current;
    if (!item || !el) return;
    const head = whole ? HEAD_HEIGHT : 0;
    const left = item.x < el.scrollLeft + 16 ? item.x - 16 : Math.max(el.scrollLeft, item.x + item.width + 16 - el.clientWidth);
    const top = item.y < el.scrollTop + head ? item.y - head - 12 : Math.max(el.scrollTop, item.y + item.height + 12 - el.clientHeight);
    el.scrollLeft = Math.max(0, left);
    el.scrollTop = Math.max(0, top);
  };
  const goTo = (id: string): void => {
    show(id);
    setActive(id);
    pendingFocus.current = id;
  };
  // The panel under the graph takes some of its room, and a task may be chosen in the List: its card is seen either way.
  useLayoutEffect(() => { if (focusId) show(focusId); }, [focusId]);

  // --- The picture put in order anew, or the plan changed: what was at the top stays there, and the focus is not lost with a card that was folded.
  const focused = useRef<string | null>(null);
  useLayoutEffect(() => {
    const was = drawn.current;
    drawn.current = layout && shape && { held, arrangement, whole, shape, layout, cards: new Set(layout.cards) };
    if (!was || !layout || was.layout === layout) return;
    const el = scroller.current;
    const top = was.whole === whole ? firstInView(was.layout, scrolled.current, items) : undefined;
    if (el && top) {
      const { left, top: down } = scrolled.current;
      if (down > 0) el.scrollTop = down + items.get(top.id)!.y - top.y;
      // A stage that had no card gets the width for one: what stands after it stays in its place on the screen.
      if (was.held === held && items.get(top.id)!.x !== top.x) el.scrollLeft = left + items.get(top.id)!.x - top.x;
    }
    const lost = focused.current;
    if (lost && !faceOf(lost)) {
      const now = [...items.values()].find(({ ids }) => ids.includes(lost))?.id ?? layout.cards[0];
      if (now) { setActive(now); pendingFocus.current = now; }
    }
  }, [layout, held, arrangement, shape, whole]);

  // One hover peek's timer, kept across renders: one closed over a render's own actions was never the one a leave cleared.
  const peekTimer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(peekTimer.current), []);

  const impl = {
    // A click or Enter shows the task in the plan list; only Open chat opens a tab.
    select(id: string) { setActive(id); host.revealTask(id); },
    openChat(id: string) { selection.onChange(id); host.openTask(id, 'chat'); },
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
      const to = layout && navigate(layout, id, key);
      if (to?.kind === 'go') goTo(to.id);
      else if (to) setMenu({ kind: 'choose', id, at: 'node', ids: to.ids, toward: key === 'ArrowLeft' ? 'dependencies' : 'dependents' });
    },
    menu(id: string, at: MenuAnchor | 'node') { setMenu({ kind: 'commands', id, at }); },
    closePeek() { setPinned(null); setHovered(null); },
  };
  // Stable forwarders: the cards are memoized, and a changing actions object would re-render all of them.
  const latest = useRef(impl);
  latest.current = impl;
  const actions = useMemo<CardActions>(() => ({
    select: (id) => latest.current.select(id), openChat: (id) => latest.current.openChat(id),
    openSubplanner: (id) => latest.current.openSubplanner(id),
    togglePeek: (id) => latest.current.togglePeek(id), hover: (id) => latest.current.hover(id), move: (id, key) => latest.current.move(id, key),
    menu: (id, at) => latest.current.menu(id, at),
  }), []);

  // --- Menus: a task's commands, or the choice of which line to follow.
  const menuNode = menu ? nodes.get(menu.id) : undefined;
  const nameOf = (id: string): string => {
    const task = byId.get(id);
    const item = items.get(id);
    return task ? `#${task.order} ${task.title}` : item ? pieceLabel(pieceNow(item, standing.over)) : id;
  };
  const menuCommands: readonly { id: string; label: string }[] = !menu ? []
    : menu.kind === 'choose' ? menu.ids.map((id) => ({ id, label: nameOf(id) }))
      : !menuNode ? []
        : menu.kind === 'commands' ? nodeCommands(menuNode, plansOf.has(menuNode.id))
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
    }
  };

  const openPicker = (label: string, ids: readonly string[], at: DOMRect, from: string | null): void => {
    setPicker({ label, ids, at, from });
  };
  const closePicker = useCallback((): void => {
    setPicker((was) => { if (was?.from) pendingFocus.current = was.from; return null; });
  }, []);
  const letGo = (): void => {
    const back = selectedId && (items.has(selectedId) ? selectedId : [...items.values()].find(({ ids }) => ids.includes(selectedId))?.id);
    if (back) { setActive(back); pendingFocus.current = back; }
    selection.onChange(null);
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') return;
    if (pinned || hovered) { event.stopPropagation(); impl.closePeek(); } else if (focusId) { event.stopPropagation(); letGo(); }
  };
  const onBackgroundClick = (event: MouseEvent): void => {
    if ((event.target as HTMLElement).closest('.graph-card, .graph-piece, button')) return;
    impl.closePeek();
    setMenu(null);
    if (focusId) letGo();
  };

  // --- The lines, once for each layout: they start and end on cards whose places are known, so nothing is measured.
  const lines = useMemo(() => {
    const links = (layout?.rows ?? []).flatMap((row) => row.links);
    const paths = routeEdges(new Map<string, Box>(items), layout?.columns ?? [], links);
    return links.map((link) => ({ ...link, path: paths.get(link.id) }));
  }, [layout, items]);

  if (!read.ok) return <p className="plan-graph-note" role="alert">{read.reason}</p>;
  if (!layout) return <div className="plan-graph" />;

  // A pointer passing by opens it only where there is live output to read; Space always does.
  const peekId = pinned ?? (hovered && hovered !== selectedId && standing.live.has(hovered) && state.taskOutput[hovered]?.trim() ? hovered : null);
  const done = list?.groups.find(({ id }) => id === 'done')?.rows ?? [];
  const isAside = (item: LayoutItem): boolean => !!related && !item.ids.some((id) => related.has(id));
  /** What a count and a card share: which one Tab enters at, and the keys that lead on from it. */
  const roving = (id: string) => ({
    'data-item': id,
    tabIndex: id === tabbableId ? 0 : -1,
    onKeyDown: (event: KeyboardEvent) => { if (NAV_KEYS.has(event.key)) { event.preventDefault(); impl.move(id, event.key as NavKey); } },
  });
  const piece = (item: LayoutItem): JSX.Element => (
    <div key={item.id} className="graph-piece" role="gridcell" data-kind={item.kind} data-aside={isAside(item) || undefined} style={{ left: item.x, top: item.y, width: item.width, height: item.height }}>
      <button type="button" {...roving(item.id)} aria-description={pieceMeaning(item)} aria-haspopup="dialog" onClick={(event) => openPicker(pieceLabel(item), item.ids, event.currentTarget.getBoundingClientRect(), item.id)}>
        {pieceLabel(item)}
      </button>
    </div>
  );

  return (
    <div
      className="plan-graph" ref={root} onKeyDown={onKeyDown}
      onFocus={(event) => { focused.current = event.target.dataset.item ?? null; }} onBlur={() => { focused.current = null; }}
    >
      <div className="plan-graph-strip" role="toolbar" aria-label="Graph controls">
        <div className="graph-switch" role="group" aria-label="Show">
          {[false, true].map((all) => <button key={String(all)} type="button" aria-pressed={whole === all} onClick={() => setWhole(all)}>{all ? 'Whole plan' : 'Now'}</button>)}
        </div>
        <span className="graph-strip-spacer" />
        {done.length > 0 && (
          <button type="button" className="graph-done" data-item="done" aria-label={`${done.length} done in all`} aria-haspopup="dialog" onClick={(event) => openPicker('Done', done.map(({ task }) => task.id), event.currentTarget.getBoundingClientRect(), 'done')}>
            <StatusIndicator status="passed" size={12} />{done.length} done
          </button>
        )}
      </div>
      {layout.rows.length === 0 && <p className="graph-empty">{done.length > 0 ? 'All done.' : 'No tasks yet.'}</p>}
      <div className="plan-graph-scroller" ref={scroller} role="grid" aria-label="Plan graph" onClick={onBackgroundClick} onScroll={(event) => { scrolled.current = { left: event.currentTarget.scrollLeft, top: event.currentTarget.scrollTop }; }}>
        <div className="graph-canvas" data-turn={turn === 0 ? undefined : turn % 2 ? 'odd' : 'even'} role="presentation" style={{ width: layout.width, height: layout.height }}>
          {layout.stages.length > 0 && (
            <div className="graph-stages" role="row" aria-label="Stages">
              {layout.stages.map(({ stage, left, width, done: over }) => (
                <div key={stage} role="columnheader" className="graph-stage" style={{ left, width }}>
                  <span>Stage {stage}</span>
                  {over.length > 0 && (
                    <button type="button" {...roving(stageId(stage))} aria-haspopup="dialog" onClick={(event) => openPicker(`Stage ${stage}, done`, over, event.currentTarget.getBoundingClientRect(), stageId(stage))}>
                      {over.length} done
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
          <svg className="graph-edges" aria-hidden="true">
            {lines.map(({ id, source, target, path }) => {
              const tone = !related ? undefined : isAside(items.get(source)!) || isAside(items.get(target)!) ? 'faint' : 'related';
              return <path key={id} className="graph-edge" d={path} data-tone={tone} />;
            })}
          </svg>
          <CardActionsContext.Provider value={actions}>
            {layout.rows.map((row, i) => (
              // Named, or a screen reader makes a name of every title in it.
              <div key={row.key} role="row" aria-label={`Row ${i + 1} of ${layout.rows.length}`}>
                {row.items.map((item) => {
                  const node = item.kind === 'card' ? nodes.get(item.id) : undefined;
                  if (!node) return item.kind === 'card' ? null : piece(pieceNow(item, standing.over));
                  return (
                    <TaskCard
                      key={item.id} node={node} item={item} over={standing.over.has(item.id)} asks={standing.asks.has(item.id)}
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
          task={near.task} statusOf={statusOf} before={near.before} after={near.after} onPick={(id) => { impl.select(id); if (items.has(id)) goTo(id); }}
          onAll={(label, all, at) => openPicker(label, all.map(({ id }) => id), at, 'more')} onClose={letGo}
        />
      )}
      {picker && <TaskPicker label={picker.label} tasks={picker.ids.flatMap((id) => byId.get(id) ?? [])} statusOf={statusOf} at={picker.at} onClose={closePicker} onPick={(id) => { setPicker(null); impl.select(id); if (items.has(id)) goTo(id); }} />}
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
