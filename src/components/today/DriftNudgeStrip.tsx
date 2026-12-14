import { PACE_STATUS_CLASS, PACE_STATUS_LABEL } from '../../lib/pace';
import type { DriftNudge } from '../../lib/drift-nudge';
import { DRIFT_PROMPT } from '../../lib/prompt-slot';
import RescueStrip, { rescueQuestion, type RescueHandlers } from './RescueStrip';

interface DriftNudgeStripProps extends RescueHandlers {
  nudge: DriftNudge;
  onNotToday: () => void;
}

/**
 * RFC 0002 drift nudge: one key result behind its Pace marker, one rescue. The
 * pace status is a text label (grey at 0%, ADR-0020).
 */
export default function DriftNudgeStrip({ nudge, onNotToday, ...handlers }: DriftNudgeStripProps) {
  return (
    <RescueStrip
      promptId={DRIFT_PROMPT}
      krTitle={nudge.krTitle}
      status={{
        text: PACE_STATUS_LABEL[nudge.paceStatus],
        className: nudge.zero ? 'zero' : PACE_STATUS_CLASS[nudge.paceStatus],
      }}
      summary={nudge.summary}
      rescue={nudge.rescue}
      question={rescueQuestion(nudge.rescue, name => `${name} has no tick for two days.`)}
      dismissLabel="Not today"
      onDismiss={onNotToday}
      {...handlers}
    />
  );
}
