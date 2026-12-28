import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { RunTask } from '@ordewell/core';
import { StatusIndicator, type StatusId } from '@ordewell/ui/design';

/** How a task stands, as its card and its row in the List say it. */
export type StatusOfTask = (task: RunTask) => StatusId;

/** A task in a list of them: its state, its number and its title. */
export function TaskLine({ task, statusOf, onPick }: { task: RunTask; statusOf: StatusOfTask; onPick(id: string): void }): JSX.Element {
  return (
    <button type="button" className="graph-line" title={task.title} onClick={() => onPick(task.id)}>
      <StatusIndicator status={statusOf(task)} size={12} />
      <span className="graph-line-order">#{task.order}</span>
      <span className="graph-line-title">{task.title}</span>
    </button>
  );
}

/** The tasks a counted piece stands for, beside it. It lies over the graph, so opening it moves nothing. */
export function TaskPicker({ label, tasks, statusOf, at, onPick, onClose }: { label: string; tasks: readonly RunTask[]; statusOf: StatusOfTask; at: DOMRect; onPick(id: string): void; onClose(): void }): JSX.Element {
  const root = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState({ left: at.left, top: at.bottom + 6 });
  useLayoutEffect(() => {
    const box = root.current!.getBoundingClientRect();
    const below = at.bottom + 6;
    setPlace({
      // Under its button, and to the left of it where the button is at the graph's right end.
      left: Math.max(8, at.left > window.innerWidth / 2 ? at.right - box.width : at.left),
      top: below + box.height <= window.innerHeight - 8 ? below : Math.max(8, window.innerHeight - box.height - 8),
    });
    root.current!.querySelector('button')?.focus();
  }, [at]);
  useEffect(() => {
    const away = (event: PointerEvent): void => { if (!root.current?.contains(event.target as Node)) onClose(); };
    document.addEventListener('pointerdown', away, true);
    return () => document.removeEventListener('pointerdown', away, true);
  }, [onClose]);
  const onKeyDown = (event: KeyboardEvent): void => {
    // Hundreds of lines are no place to Tab through: Tab leaves, as it leaves a menu.
    if (event.key === 'Escape' || event.key === 'Tab') { event.preventDefault(); event.stopPropagation(); onClose(); return; }
    const lines = [...root.current!.querySelectorAll<HTMLElement>('button')];
    const at = lines.indexOf(document.activeElement as HTMLElement);
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: lines.length - 1 }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    lines[Math.max(0, Math.min(lines.length - 1, to))]?.focus();
  };
  return (
    <div ref={root} className="graph-picker" role="dialog" aria-label={label} style={place} onKeyDown={onKeyDown}>
      {tasks.map((task) => <TaskLine key={task.id} task={task} statusOf={statusOf} onPick={onPick} />)}
    </div>
  );
}
