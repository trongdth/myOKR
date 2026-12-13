import { useId } from 'react';
import type { ReviewNudge, ReviewNudgeVariant } from '../../lib/review-nudge';

const COPY: Record<ReviewNudgeVariant, { summary: string; action: string }> = {
  due: { summary: 'Last week is ready to review. It takes a few minutes.', action: 'Start review' },
  draft: { summary: 'Your weekly review draft is ready to finish.', action: 'Continue review' },
  backlog: { summary: 'Missed a few weeks? Start fresh with last week.', action: 'Review last week' },
};

interface ReviewNudgeStripProps {
  nudge: ReviewNudge;
  onReview: () => void;
  onNotThisWeek: () => void;
}

/**
 * RFC 0003 weekly review prompt: only ever about last week, never a count of
 * missed weeks. The drift nudge's flat hairline surface and ghost buttons:
 * Start focus stays the single primary action on Day plan.
 */
export default function ReviewNudgeStrip({ nudge, onReview, onNotThisWeek }: ReviewNudgeStripProps) {
  const titleId = useId();
  const copy = COPY[nudge.variant];
  return (
    <section className="review-nudge" aria-labelledby={titleId}>
      <div className="review-nudge-text">
        <span id={titleId} className="review-nudge-title">Weekly review</span>
        <p className="review-nudge-summary">{copy.summary}</p>
      </div>
      <div className="review-nudge-actions">
        <button type="button" className="review-nudge-btn" onClick={onReview}>{copy.action}</button>
        <button type="button" className="review-nudge-btn" onClick={onNotThisWeek}>Not this week</button>
      </div>
    </section>
  );
}
