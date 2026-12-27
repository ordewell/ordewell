import { uiText } from '@ordewell/core/plan-utils';
import { useId, useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import type { TaskScreenAction } from '../chat/taskActions';
import { Button } from '../design/Button';
import { StatusIndicator, type StatusLook } from '../design/status';

/** The views of a task or a subplanner, in its head. */
export function ViewTabs<Id extends string>({ label, views, shown, onShow }: { label: string; views: readonly { id: Id; label: string; note?: string; spoken?: string }[]; shown: Id; onShow: (id: Id) => void }): JSX.Element {
  return (
    <div className="phone-tabs" role="tablist" aria-label={label}>
      {views.map((view) => (
        <button key={view.id} type="button" role="tab" className="phone-tab" aria-selected={shown === view.id} aria-label={view.spoken} onClick={() => onShow(view.id)}>
          {view.label}{view.note !== undefined && <span className="phone-tab-note">{view.note}</span>}
        </button>
      ))}
    </div>
  );
}

/**
 * A task's or a subplanner's one row under its title in the app's bar: how it stands, an answer
 * it waits for, and its views. The whole title, who works on it and what else
 * can be done to it are a tap on its status away.
 */
export function TaskHead({ title, status, line, views, onAnswer, actions, onAction, attemptsRef, about = 'About this task' }: {
  title: string;
  status: Pick<StatusLook, 'id' | 'label'>;
  /** The status in full, with its reason and who works on it. */
  line: string;
  views: ReactNode;
  /** Set while the task waits for one. */
  onAnswer?: () => void;
  actions: readonly TaskScreenAction[];
  onAction: (action: TaskScreenAction) => void;
  /** Where its log draws which attempt is shown. */
  attemptsRef?: (place: HTMLElement | null) => void;
  /** What a tap on its status opens. */
  about?: string;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const panel = useId();
  return (
    <header className="phone-task-head">
      <div className="phone-task-line">
        <button type="button" className="phone-task-status" aria-expanded={open} aria-controls={panel} aria-label={`${line}. ${about}`} onClick={() => setOpen(!open)}>
          <StatusIndicator status={status.id} />
          {!onAnswer && <span className="phone-task-word">{status.label}</span>}
          <ChevronDown size={12} aria-hidden="true" />
        </button>
        {onAnswer && <Button variant="primary" className="phone-task-answer" onClick={onAnswer}>{uiText("Answer")}</Button>}
        <div className="phone-task-views" onClick={() => setOpen(false)}>{views}</div>
      </div>
      {/* A tap beside it closes it, as beside the system's own menus. */}
      {open && <div className="phone-task-scrim" aria-hidden="true" onClick={() => setOpen(false)} />}
      <section id={panel} className="phone-task-about" aria-label={about} hidden={!open}>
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
