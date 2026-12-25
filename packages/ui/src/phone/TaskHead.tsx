import { useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import type { TaskScreenAction } from '../chat/taskActions';
import { Button } from '../design/Button';
import { StatusIndicator, type StatusLook } from '../design/status';

/**
 * A task's one row under its title in the app's bar: how it stands, an answer
 * it waits for, and its views. The whole title, who works on it and what else
 * can be done to it are a tap on its status away.
 */
export function TaskHead({ title, status, line, views, onAnswer, actions, onAction, attemptsRef }: {
  title: string;
  status: StatusLook;
  /** The status in full, with its reason and who works on it. */
  line: string;
  views: ReactNode;
  /** Set while the task waits for one. */
  onAnswer?: () => void;
  actions: readonly TaskScreenAction[];
  onAction: (action: TaskScreenAction) => void;
  /** Where its log draws which attempt is shown. */
  attemptsRef: (place: HTMLElement | null) => void;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <header className="phone-task-head">
      <div className="phone-task-line">
        <button type="button" className="phone-task-status" aria-expanded={open} aria-controls="task-about" aria-label={`${line}. About this task`} onClick={() => setOpen(!open)}>
          <StatusIndicator status={status.id} />
          {!onAnswer && <span className="phone-task-word">{status.label}</span>}
          <ChevronDown size={12} aria-hidden="true" />
        </button>
        {onAnswer && <Button variant="primary" className="phone-task-answer" onClick={onAnswer}>Answer</Button>}
        <div className="phone-task-views" onClick={() => setOpen(false)}>{views}</div>
      </div>
      {/* A tap beside it closes it, as beside the system's own menus. */}
      {open && <div className="phone-task-scrim" aria-hidden="true" onClick={() => setOpen(false)} />}
      <section id="task-about" className="phone-task-about" aria-label="About this task" hidden={!open}>
        <h2>{title}</h2>
        <p>{line}</p>
        <div ref={attemptsRef} />
        {actions.length > 0 && (
          <div className="phone-task-actions">
            {actions.map((action) => <Button key={action.label} onClick={() => { setOpen(false); onAction(action); }}>{action.label}</Button>)}
          </div>
        )}
      </section>
    </header>
  );
}
