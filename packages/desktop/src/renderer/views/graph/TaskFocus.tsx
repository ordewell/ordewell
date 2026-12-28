import { ArrowRight, X } from 'lucide-react';
import type { RunTask } from '@ordewell/core';
import { Icon, IconButton } from '@ordewell/ui/design';
import { TaskLine, type StatusOfTask } from './TaskPicker';

const SHOWN = 3;

function Side({ title, none, tasks, statusOf, onPick, onAll }: { title: string; none: string; tasks: readonly RunTask[]; statusOf: StatusOfTask; onPick(id: string): void; onAll(at: DOMRect): void }): JSX.Element {
  const more = tasks.length - SHOWN;
  return (
    <section className="graph-focus-side" aria-label={title}>
      <h3>{tasks.length > 0 ? title : none}</h3>
      {tasks.slice(0, SHOWN).map((task) => <TaskLine key={task.id} task={task} statusOf={statusOf} onPick={onPick} />)}
      {more > 0 && <button type="button" className="graph-focus-more" onClick={(event) => onAll(event.currentTarget.getBoundingClientRect())}>{more} more</button>}
    </section>
  );
}

/**
 * What the selected task waited for, and what waits for it, by name: the
 * finished ones too, which the graph itself holds folded. It stands under the
 * graph, so nothing in it moves for a selection.
 */
export function TaskFocus({ task, before, after, statusOf, onPick, onAll, onClose }: {
  task: RunTask; statusOf: StatusOfTask; before: readonly RunTask[]; after: readonly RunTask[];
  onPick(id: string): void; onAll(label: string, tasks: readonly RunTask[], at: DOMRect): void; onClose(): void;
}): JSX.Element {
  return (
    <div className="graph-focus" role="region" aria-label={`#${task.order} ${task.title}`}>
      <Side title={before.some(({ status }) => status !== 'completed' && status !== 'skipped') ? 'Waits for' : 'Waited for'} none="Waited for nothing" tasks={before} statusOf={statusOf} onPick={onPick} onAll={(at) => onAll('Before it', before, at)} />
      <Icon icon={ArrowRight} size={14} />
      <strong className="graph-focus-task" title={task.title}><span className="graph-card-order">#{task.order}</span> {task.title}</strong>
      <Icon icon={ArrowRight} size={14} />
      <Side title="Waits for it" none="Nothing waits for it" tasks={after} statusOf={statusOf} onPick={onPick} onAll={(at) => onAll('After it', after, at)} />
      <IconButton icon={X} size={14} label="Show all again" className="graph-focus-close" onClick={onClose} />
    </div>
  );
}
