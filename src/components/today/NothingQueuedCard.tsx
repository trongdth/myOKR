import { useId, useState } from 'react';
import { showStarterForm } from '../../lib/first-win';
import StarterTaskForm from './StarterTaskForm';

interface NothingQueuedCardProps {
  /** The key result the form adds a task for, or null when no task can move one. */
  target: { krTitle: string } | null;
  /** The form's text lives with the caller, so it survives this card re-rendering. */
  value: string;
  onChange: (value: string) => void;
  busy: boolean;
  onAddTask: (title: string) => void;
  onGoToTasks: () => void;
  /**
   * A prompt that offers its own task rescue is on screen: the form steps aside,
   * so the plan never shows two starter buttons. It never hides while it holds
   * text or focus.
   */
  stepAside: boolean;
}

/**
 * RFC 0004: the NOW area of an empty plan. The panels stay; this replaces the
 * old dead-end box with a one-line way to add a first step, and a way to Tasks.
 */
export default function NothingQueuedCard({ target, value, onChange, busy, onAddTask, onGoToTasks, stepAside }: NothingQueuedCardProps) {
  const titleId = useId();
  const [focused, setFocused] = useState(false);
  const showForm = showStarterForm({ hasTarget: !!target, stepAside, hasText: value.trim() !== '', focused });
  const goToTasks = <button type="button" className="drift-nudge-btn" onClick={onGoToTasks}>Go to Tasks</button>;

  return (
    <section className="today-nothing-queued" aria-labelledby={titleId}>
      <h2 id={titleId} className="today-nothing-queued-title">Nothing queued for today.</h2>
      {showForm && target ? (
        <div onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}>
          <StarterTaskForm
            value={value}
            onChange={onChange}
            placeholder={`First step for ${target.krTitle}`}
            busy={busy}
            onSubmit={onAddTask}
            ariaLabel={`First step for ${target.krTitle}`}
          >
            {goToTasks}
          </StarterTaskForm>
        </div>
      ) : (
        <div className="today-nothing-queued-actions">{goToTasks}</div>
      )}
    </section>
  );
}
