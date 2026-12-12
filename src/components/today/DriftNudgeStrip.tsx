import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { PACE_STATUS_CLASS, PACE_STATUS_LABEL } from '../../lib/pace';
import type { DriftNudge } from '../../lib/drift-nudge';

/** Starter task titles are short, single-line names. */
const TITLE_MAX = 200;

interface DriftNudgeStripProps {
  nudge: DriftNudge;
  /** A rescue is being saved: actions are disabled so nothing runs twice. */
  busy: boolean;
  onShowHabit: (habitId: string, habitName: string) => void;
  onAddToToday: (taskId: string, taskTitle: string) => void;
  onMoveToCycle: (taskId: string, taskTitle: string) => void;
  onAddStarterTask: (title: string) => void;
  onNotToday: () => void;
  /** The starter form opened or closed: the parent locks this nudge while it is open. */
  onFormOpenChange: (open: boolean) => void;
}

/** The rescue question that follows the forward-looking summary. */
function questionFor(nudge: DriftNudge): string {
  const r = nudge.rescue;
  switch (r.kind) {
    case 'show_habit':
      return `${r.habitName} has no tick for two days.`;
    case 'add_to_today':
      return `Add "${r.taskTitle}" to today?`;
    case 'move_to_cycle':
      return `"${r.taskTitle}" still counts for an earlier cycle. Move it to this cycle?`;
    case 'starter_task':
      return 'Add a starter task for today?';
  }
}

const PRIMARY_LABEL: Record<DriftNudge['rescue']['kind'], string> = {
  show_habit: 'Show habit',
  add_to_today: 'Add to today',
  move_to_cycle: 'Move to this cycle',
  starter_task: 'Add starter task',
};

/**
 * RFC 0002 drift nudge: one key result behind its Pace marker, one rescue.
 * Flat hairline surface, a text status label (grey at 0%), ghost buttons only:
 * Start focus stays the single primary action on Day plan.
 */
export default function DriftNudgeStrip({
  nudge, busy, onShowHabit, onAddToToday, onMoveToCycle, onAddStarterTask, onNotToday, onFormOpenChange,
}: DriftNudgeStripProps) {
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

  const statusClass = nudge.zero ? 'zero' : PACE_STATUS_CLASS[nudge.paceStatus];
  const trimmed = title.trim();

  const runPrimary = () => {
    const r = nudge.rescue;
    if (r.kind === 'show_habit') onShowHabit(r.habitId, r.habitName);
    else if (r.kind === 'add_to_today') onAddToToday(r.taskId, r.taskTitle);
    else if (r.kind === 'move_to_cycle') onMoveToCycle(r.taskId, r.taskTitle);
    else setForm(true);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!trimmed || busy) return;
    onAddStarterTask(trimmed);
  };

  return (
    <section className="drift-nudge" aria-labelledby={titleId}>
      <div className="drift-nudge-text">
        <div className="drift-nudge-head">
          <span id={titleId} className="drift-nudge-title" title={nudge.krTitle}>{nudge.krTitle}</span>
          <span className={`drift-nudge-status ${statusClass}`}>{PACE_STATUS_LABEL[nudge.paceStatus]}</span>
        </div>
        <p className="drift-nudge-summary">
          {nudge.summary} {formOpen ? 'Add a starter task for today?' : questionFor(nudge)}
        </p>
      </div>

      {formOpen ? (
        <form className="drift-nudge-form" onSubmit={submit}>
          <input
            ref={inputRef}
            type="text"
            className="drift-nudge-input"
            aria-label="Starter task title"
            placeholder={`First step for ${nudge.krTitle}`}
            value={title}
            maxLength={TITLE_MAX}
            onChange={e => setTitle(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Escape') {
                e.preventDefault();
                setForm(false);
              }
            }}
          />
          <button type="submit" className="drift-nudge-btn" disabled={!trimmed || busy}>Add task</button>
          <button
            type="button"
            className="drift-nudge-btn"
            onClick={() => setForm(false)}
          >
            Cancel
          </button>
        </form>
      ) : (
        <div className="drift-nudge-actions">
          <button ref={primaryRef} type="button" className="drift-nudge-btn" onClick={runPrimary} disabled={busy}>
            {PRIMARY_LABEL[nudge.rescue.kind]}
          </button>
          <button type="button" className="drift-nudge-btn" onClick={onNotToday} disabled={busy}>
            Not today
          </button>
        </div>
      )}
    </section>
  );
}
