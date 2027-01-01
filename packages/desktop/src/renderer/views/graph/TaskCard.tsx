import { createContext, memo, useContext, type KeyboardEvent } from 'react';
import { MessageSquare } from 'lucide-react';
import { ElapsedTime } from '@ordewell/ui';
import { ChildPlanGlyph, IconButton, StatusIndicator, useRunnerName } from '@ordewell/ui/design';
import type { GraphNode, LaneView } from './graphModel';
import { NAV_KEYS, type LayoutItem, type NavKey } from './graphLayout';
import type { Peek } from './peek';

/** What a card can ask of the graph; stable, so a memoized card never draws again for it. */
export interface CardActions {
  /** Shows the task in the plan's List. */
  select(id: string): void;
  openChat(id: string): void;
  openSubplanner(id: string): void;
  togglePeek(id: string): void;
  hover(id: string | null): void;
  move(id: string, key: NavKey): void;
  menu(id: string, at: { x: number; y: number } | 'node'): void;
}

export const CardActionsContext = createContext<CardActions | null>(null);

export interface TaskCardProps {
  node: GraphNode;
  item: LayoutItem;
  /** Over since the graph last put itself in order: it stays in its place, quieter, until a calm moment. */
  over: boolean;
  /** It needs the person, as the List has it: also one that has not started and waits for a merge. */
  asks: boolean;
  selected: boolean;
  /** Another task is selected and this one has nothing to do with it. */
  aside: boolean;
  /** The one card in the tab order (roving tabindex): Tab enters the graph once. */
  tabbable: boolean;
  peek: Peek | null;
  /** Its task has a child plan to open. */
  subplanner?: boolean;
}

function who(lane: LaneView, nameOf: (runner: string) => string): string {
  switch (lane.kind) {
    case 'ai': return lane.runner ? nameOf(lane.runner) : lane.model;
    case 'script': return 'Script';
    case 'user': return 'You';
    case 'delegated': return 'Subplanner';
  }
}

/** The one thing worth saying of a task past its title: what is wrong or asked first, then how far it is. */
function noteOf(node: GraphNode): { text: string; tone?: 'attention' | 'failed'; title?: string } | null {
  const { row, flags, loop, lane } = node;
  // Nothing went wrong in one a restart cut: its word, and why on hover.
  if (node.status.id === 'interrupted') return { text: node.status.label, tone: 'attention', title: node.verdictReason ?? undefined };
  if (row.failure) return { text: row.failure, tone: 'failed', title: node.verdictReason ?? row.failure };
  if (node.status.id === 'failed') return { text: 'Failed', tone: 'failed', title: node.verdictReason ?? undefined };
  if (node.signIn) return { text: 'Signed out', tone: 'attention', title: node.signIn.hint };
  if (node.status.id === 'needs-you') return { text: 'Needs you', tone: 'attention', title: node.statusLine };
  const flag = flags[0];
  if (flag) return { text: flag.label, title: flag.title, ...(flag.kind === 'approval' || flag.kind === 'waits-for-approval' ? { tone: 'attention' as const } : {}) };
  if (loop?.role === 'check') {
    const [round, most] = loop.label.split('/');
    // Before its first round it is in none.
    return { text: round === '1' && !node.task.attempted ? `Up to ${most} rounds` : `Round ${round} of ${most}`, title: loop.title };
  }
  if (lane.kind === 'delegated' && row.delegated?.progress) return { text: row.delegated.progress, title: lane.counts ?? undefined };
  return null;
}

/**
 * A task in the graph: its title, who does it, and at most one more word. The
 * rest is in the List, one click away.
 */
function TaskCardView({ node, item, over, asks, selected, aside, tabbable, peek, subplanner = false }: TaskCardProps): JSX.Element {
  const actions = useContext(CardActionsContext)!;
  const tab = tabbable ? 0 : -1;
  const nameOf = useRunnerName();
  const note = over ? null : noteOf(node);

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (NAV_KEYS.has(event.key)) {
      event.preventDefault();
      actions.move(node.id, event.key as NavKey);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      actions.select(node.id);
    } else if (event.key === ' ') {
      event.preventDefault();
      actions.togglePeek(node.id);
    } else if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
      event.preventDefault();
      actions.menu(node.id, 'node');
    }
  };

  return (
    <div
      className="graph-card"
      role="gridcell"
      style={{ left: item.x, top: item.y, width: item.width, height: item.height }}
      data-id={node.id}
      data-status={node.status.id}
      data-over={over || undefined}
      data-asks={asks || undefined}
      data-selected={selected || undefined}
      data-aside={aside || undefined}
      onMouseEnter={() => actions.hover(node.id)}
      onMouseLeave={() => actions.hover(null)}
      onContextMenu={(event) => { event.preventDefault(); actions.menu(node.id, { x: event.clientX, y: event.clientY }); }}
    >
      <button
        type="button"
        className="graph-card-face"
        data-item={node.id}
        tabIndex={tab}
        aria-label={asks && node.status.id !== 'needs-you' ? `${node.label}, needs you` : node.label}
        aria-description={node.description}
        aria-current={selected ? 'true' : undefined}
        aria-haspopup="menu"
        onClick={() => actions.select(node.id)}
        onKeyDown={onKeyDown}
      >
        <StatusIndicator status={node.status.id} size={14} label={node.statusLine} className="graph-card-shape" />
        <span className="graph-card-title" title={node.title}><span className="graph-card-order">#{node.orderLabel}</span> {node.title}</span>
        <span className="graph-card-foot">
          <span className="graph-card-who" title={node.assignment ?? undefined}>{who(node.lane, nameOf)}</span>
          {note && <span className="graph-card-note" data-tone={note.tone ?? (asks ? 'attention' : undefined)} title={note.title}>{note.text}</span>}
          {!note && !over && node.since && <ElapsedTime since={node.since} className="graph-card-note" />}
        </span>
      </button>
      {subplanner ? (
        <IconButton icon={ChildPlanGlyph} size={14} className="graph-card-chat" tabIndex={tab} label={`Open subplanner: #${node.orderLabel} ${node.title}`} onClick={() => actions.openSubplanner(node.id)} />
      ) : node.row.chatAvailable && (
        <IconButton icon={MessageSquare} size={14} className="graph-card-chat" tabIndex={tab} label={`Open chat for #${node.orderLabel} ${node.title}`} onClick={() => actions.openChat(node.id)} />
      )}
      {peek && (
        <div className="graph-peek" role="status">
          <strong>{peek.heading}</strong>
          {peek.lines.length > 0 && <pre>{peek.lines.join('\n')}</pre>}
        </div>
      )}
    </div>
  );
}

/** `viewKey` is the node's own word for "what I draw changed", so a status tick draws again only the card it is about. */
export const TaskCard = memo(TaskCardView, (a, b) =>
  a.node.viewKey === b.node.viewKey && a.item.x === b.item.x && a.item.y === b.item.y && a.item.width === b.item.width
  && a.over === b.over && a.asks === b.asks && a.selected === b.selected && a.aside === b.aside && a.tabbable === b.tabbable && a.subplanner === b.subplanner
  && a.peek?.heading === b.peek?.heading && a.peek?.lines.join('\n') === b.peek?.lines.join('\n'));
