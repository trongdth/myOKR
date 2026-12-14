import { useEffect, useId, useRef, useState } from 'react';
import type { KrRescue } from '../../lib/kr-rescue';
import type { SlotPromptId } from '../../lib/prompt-slot';
import StarterTaskForm from './StarterTaskForm';

export const STARTER_QUESTION = 'Add a starter task for today?';

/**
 * The rescue question after a strip's summary. The habit case is worded by each
 * prompt (the drift nudge says the habit lapsed; the cold-start prompt never does),
 * so the caller passes it, or nothing for no question.
 */
export function rescueQuestion(rescue: KrRescue, habitQuestion?: (habitName: string) => string): string {
  switch (rescue.kind) {
    case 'show_habit':
      return habitQuestion ? habitQuestion(rescue.habitName) : '';
    case 'add_to_today':
      return `Add "${rescue.taskTitle}" to today?`;
    case 'move_to_cycle':
      return `"${rescue.taskTitle}" still counts for an earlier cycle. Move it to this cycle?`;
    case 'starter_task':
      return STARTER_QUESTION;
  }
}

/** What every strip that offers a rescue is wired to, whichever prompt it is. */
export interface RescueHandlers {
  /** A rescue is being saved: actions are disabled so nothing runs twice. */
  busy: boolean;
  onShowHabit: (habitId: string, habitName: string) => void;
  onAddToToday: (taskId: string, taskTitle: string) => void;
  onMoveToCycle: (taskId: string, taskTitle: string) => void;
  onAddStarterTask: (title: string) => void;
  /** The starter form opened or closed: the parent locks this prompt while it is open. */
  onFormOpenChange: (open: boolean) => void;
}

const PRIMARY_LABEL: Record<KrRescue['kind'], string> = {
  show_habit: 'Show habit',
  add_to_today: 'Add to today',
  move_to_cycle: 'Move to this cycle',
  starter_task: 'Add starter task',
};

export interface RescueStripProps extends RescueHandlers {
  /** Which prompt this is, for tests and styling hooks. */
  promptId: SlotPromptId;
  /** An extra root class for a prompt that differs in look. */
  variant?: string;
  krTitle: string;
  /** A small text label beside the title, in a semantic token (grey for "not started"). */
  status: { text: string; className: string };
  /** The sentence before the rescue question. */
  summary: string;
  rescue: KrRescue;
  /** The rescue question, or '' for none. */
  question: string;
  /** The ghost button that closes the prompt: "Not today" or "Not this cycle". */
  dismissLabel: string;
  onDismiss: () => void;
}

/**
 * One key result and one rescue in the Day plan prompt slot (RFC 0002 drift
 * nudge, RFC 0004 cold-start). Flat hairline surface, a text status label, ghost
 * buttons only: Start focus stays the single primary action on Day plan.
 */
export default function RescueStrip({
  promptId, variant, krTitle, status, summary, rescue, question, dismissLabel, busy,
  onShowHabit, onAddToToday, onMoveToCycle, onAddStarterTask, onDismiss, onFormOpenChange,
}: RescueStripProps) {
  const titleId = useId();
  const [formOpen, setFormOpen] = useState(false);
  const [title, setTitle] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const primaryRef = useRef<HTMLButtonElement>(null);
  const wasOpenRef = useRef(false);

  // Opening focuses the input; closing (Escape, Cancel) hands focus back to the
  // button that opened the form, so it never drops to the page body.
  useEffect(() => {
    if (formOpen) inputRef.current?.focus();
    else if (wasOpenRef.current) primaryRef.current?.focus();
    wasOpenRef.current = formOpen;
  }, [formOpen]);

  const setForm = (open: boolean) => {
    setFormOpen(open);
    if (!open) setTitle('');
    onFormOpenChange(open);
  };

  const runPrimary = () => {
    if (rescue.kind === 'show_habit') onShowHabit(rescue.habitId, rescue.habitName);
    else if (rescue.kind === 'add_to_today') onAddToToday(rescue.taskId, rescue.taskTitle);
    else if (rescue.kind === 'move_to_cycle') onMoveToCycle(rescue.taskId, rescue.taskTitle);
    else setForm(true);
  };

  const sentence = [summary, formOpen ? STARTER_QUESTION : question].filter(Boolean).join(' ');

  return (
    <section
      className={`drift-nudge${variant ? ` ${variant}` : ''}`}
      data-prompt={promptId}
      aria-labelledby={titleId}
    >
      <div className="drift-nudge-text">
        <div className="drift-nudge-head">
          <span id={titleId} className="drift-nudge-title" title={krTitle}>{krTitle}</span>
          <span className={`drift-nudge-status ${status.className}`}>{status.text}</span>
        </div>
        <p className="drift-nudge-summary">{sentence}</p>
      </div>

      {formOpen ? (
        <StarterTaskForm
          value={title}
          onChange={setTitle}
          placeholder={`First step for ${krTitle}`}
          busy={busy}
          onSubmit={onAddStarterTask}
          onCancel={() => setForm(false)}
          inputRef={inputRef}
        />
      ) : (
        <div className="drift-nudge-actions">
          <button ref={primaryRef} type="button" className="drift-nudge-btn" onClick={runPrimary} disabled={busy}>
            {PRIMARY_LABEL[rescue.kind]}
          </button>
          <button type="button" className="drift-nudge-btn" onClick={onDismiss} disabled={busy}>
            {dismissLabel}
          </button>
        </div>
      )}
    </section>
  );
}
