/**
 * Week-level review status, shared by the Weekly review Cycle picker and the
 * Day plan weekly review prompt (RFC 0003). Pure: no storage imports, so
 * pure-Node tests can pin it with fixed dates.
 */
import type { ReviewPromptType } from './domain-types';
import { addDaysStr } from './pace';

/** The fields of a WeeklyReview this module reads. */
export interface ReviewWeekLike {
  weekStartDate: string;
  completedAt?: string;
  prompts?: Array<{ type: ReviewPromptType; answer: string }>;
}

// A draft is an autosaved, unfinished review; only finished reviews drive KR
// sync, the progress-over-time chart, and at-risk streaks (ADR-0019).
export function isDraftReview(review: { completedAt?: string }): boolean {
  return !review.completedAt;
}

// Completed review wins; a week's draft is the fallback. At most one of each
// exists per week (upserts dedupe by weekStartDate).
export function findReviewForWeek<R extends ReviewWeekLike>(reviews: readonly R[], weekStart: string): R | null {
  let draft: R | null = null;
  for (const r of reviews) {
    if (r.weekStartDate !== weekStart) continue;
    if (!isDraftReview(r)) return r;
    draft = draft ?? r;
  }
  return draft;
}

/** The Sunday of the week that starts on this Monday. */
export function weekEndOf(weekStart: string): string {
  return addDaysStr(weekStart, 6);
}

/** A finished week: its Sunday has passed, so it can be reviewed. */
export function isFinishedWeek(weekStart: string, todayISO: string): boolean {
  return weekEndOf(weekStart) < todayISO;
}

export type WeekReviewState = 'reviewed' | 'draft' | 'none';

export function weekReviewState(reviews: readonly ReviewWeekLike[], weekStart: string): WeekReviewState {
  const found = findReviewForWeek(reviews, weekStart);
  if (!found) return 'none';
  return isDraftReview(found) ? 'draft' : 'reviewed';
}

/**
 * The One change committed for the week that starts on `weekStart`: the answer
 * in the completed review of the week right before it. A week that was skipped
 * or only drafted, or a blank answer, commits to nothing; an older week's
 * answer never stands in (RFC 0003).
 */
export function commitmentForWeek(reviews: readonly ReviewWeekLike[], weekStart: string): string | null {
  const review = findReviewForWeek(reviews, addDaysStr(weekStart, -7));
  if (!review || isDraftReview(review)) return null;
  return review.prompts?.find(p => p.type === 'one_change' && p.answer.trim())?.answer.trim() ?? null;
}
