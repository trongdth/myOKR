import { coldStartHint, type ColdStartNudge } from '../../lib/first-win';
import RescueStrip, { STARTER_QUESTION } from './RescueStrip';

interface ColdStartStripProps {
  nudge: ColdStartNudge;
  /** A rescue is being saved: actions are disabled so nothing runs twice. */
  busy: boolean;
  onShowHabit: (habitId: string, habitName: string) => void;
  onAddToToday: (taskId: string, taskTitle: string) => void;
  onMoveToCycle: (taskId: string, taskTitle: string) => void;
  onAddStarterTask: (title: string) => void;
  onNotThisCycle: () => void;
  /** The starter form opened or closed: the parent locks this prompt while it is open. */
  onFormOpenChange: (open: boolean) => void;
}

/** The rescue question after the hint. A habit needs none: the hint already names the tick. */
function questionFor(nudge: ColdStartNudge): string {
  const r = nudge.rescue;
  switch (r.kind) {
    case 'show_habit':
      return '';
    case 'add_to_today':
      return `Add "${r.taskTitle}" to today?`;
    case 'move_to_cycle':
      return `"${r.taskTitle}" still counts for an earlier cycle. Move it to this cycle?`;
    case 'starter_task':
      return STARTER_QUESTION;
  }
}

/**
 * RFC 0004 cold-start prompt: the first week of a cycle with nothing moved. It
 * names one key result, says what moves it, and offers the same rescue as the
 * drift nudge. It never claims a lapse.
 */
export default function ColdStartStrip({ nudge, onNotThisCycle, ...handlers }: ColdStartStripProps) {
  return (
    <RescueStrip
      promptId="cold-start"
      variant="cold-start-nudge"
      krTitle={nudge.krTitle}
      status={{ text: 'Not started', className: 'zero' }}
      summary={`No progress yet this cycle. ${coldStartHint(nudge.mode, nudge.habitName)}`}
      rescue={nudge.rescue}
      question={questionFor(nudge)}
      dismissLabel="Not this cycle"
      onDismiss={onNotThisCycle}
      {...handlers}
    />
  );
}
