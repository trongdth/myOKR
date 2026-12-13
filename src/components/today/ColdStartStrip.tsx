import { coldStartHint, type ColdStartNudge } from '../../lib/first-win';
import { COLD_START_PROMPT } from '../../lib/prompt-slot';
import RescueStrip, { rescueQuestion, type RescueHandlers } from './RescueStrip';

interface ColdStartStripProps extends RescueHandlers {
  nudge: ColdStartNudge;
  onNotThisCycle: () => void;
}

/**
 * RFC 0004 cold-start prompt: the first week of a cycle with nothing moved. It
 * names one key result, says what moves it, and offers the same rescue as the
 * drift nudge. It never claims a lapse, so a habit needs no question: the hint
 * already names the tick.
 */
export default function ColdStartStrip({ nudge, onNotThisCycle, ...handlers }: ColdStartStripProps) {
  return (
    <RescueStrip
      promptId={COLD_START_PROMPT}
      variant="cold-start-nudge"
      krTitle={nudge.krTitle}
      status={{ text: 'Not started', className: 'zero' }}
      summary={`No progress yet this cycle. ${coldStartHint(nudge.mode, nudge.habitName)}`}
      rescue={nudge.rescue}
      question={rescueQuestion(nudge.rescue)}
      dismissLabel="Not this cycle"
      onDismiss={onNotThisCycle}
      {...handlers}
    />
  );
}
