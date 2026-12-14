import { Plus } from 'lucide-react';

interface CycleEmptyStateProps {
  /** The month with no goals, `December`. */
  monthName: string;
  /** The month Copy takes goals from, `November`, or null when no earlier cycle has any. */
  copyFrom: string | null;
  /** A copy is being saved: the button waits so nothing runs twice. */
  copying: boolean;
  /** First-Win setup is open: the card shows its text only, so there is one ask at a time. */
  setupOpen: boolean;
  onCopy: () => void;
  onSetGoal: () => void;
}

/**
 * RFC 0004: the Current cycle panel when today's cycle has no goals or does not
 * exist yet. It names the month and offers the two ways forward.
 */
export default function CycleEmptyState({ monthName, copyFrom, copying, setupOpen, onCopy, onSetGoal }: CycleEmptyStateProps) {
  return (
    <div className="today-panel-empty today-cycle-empty">
      <div>{monthName} has no goals yet.</div>
      {!setupOpen && (
        <div className="today-cycle-empty-actions">
          {copyFrom && (
            <button type="button" className="today-add-habit-link" onClick={onCopy} disabled={copying}>
              <Plus size={13} aria-hidden="true" /> Copy {copyFrom}&apos;s goals
            </button>
          )}
          <button type="button" className="today-add-habit-link" data-action="set-goal" onClick={onSetGoal}>
            <Plus size={13} aria-hidden="true" /> Set a goal
          </button>
        </div>
      )}
    </div>
  );
}
