import { PACE_STATUS_CLASS, PACE_STATUS_LABEL } from '../../lib/pace';
import type { DriftNudge } from '../../lib/drift-nudge';
import RescueStrip, { STARTER_QUESTION } from './RescueStrip';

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
      return STARTER_QUESTION;
  }
}

/**
 * RFC 0002 drift nudge: one key result behind its Pace marker, one rescue. The
 * pace status is a text label (grey at 0%, ADR-0020).
 */
export default function DriftNudgeStrip({ nudge, onNotToday, ...handlers }: DriftNudgeStripProps) {
  return (
    <RescueStrip
      promptId="drift"
      krTitle={nudge.krTitle}
      status={{
        text: PACE_STATUS_LABEL[nudge.paceStatus],
        className: nudge.zero ? 'zero' : PACE_STATUS_CLASS[nudge.paceStatus],
      }}
      summary={nudge.summary}
      rescue={nudge.rescue}
      question={questionFor(nudge)}
      dismissLabel="Not today"
      onDismiss={onNotToday}
      {...handlers}
    />
  );
}
