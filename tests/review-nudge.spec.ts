import { test, expect } from '@playwright/test';
import {
  EMPTY_REVIEW_NUDGE_STATE,
  activeOneChange,
  hideOneChange,
  lastWeekStatus,
  parseReviewNudgeState,
  recordReviewDismissed,
  recordReviewShown,
  selectReviewNudge,
  type ReviewNudgeInput,
} from '../src/lib/review-nudge';

// RFC 0003 weekly review prompt: pure rules, pinned dates.
// December 2026 opens with the week of Mon Nov 30 (it holds Dec 1) and closes
// Sunday Dec 27; the week of Dec 28 holds Jan 1, so it opens January 2027.
// These run in Node, in the machine's time zone: key results are created at
// 09:00Z, days away from any week boundary, so the local-date floor gives the
// same answer anywhere; the floor test builds local times explicitly.

const NOV = { id: 'c-nov', month: 10, year: 2026 };
const DEC = { id: 'c-dec', month: 11, year: 2026 };
const JAN = { id: 'c-jan', month: 0, year: 2027 };
const FEB = { id: 'c-feb', month: 1, year: 2027 };

type Review = ReviewNudgeInput['reviews'][number];

function review(weekStartDate: string, extra: Partial<Review> = {}): Review {
  return { weekStartDate, completedAt: '2026-01-01T09:00:00.000Z', prompts: [], ...extra };
}

function draft(weekStartDate: string): Review {
  return { weekStartDate, prompts: [] };
}

function input(overrides: Partial<ReviewNudgeInput> = {}): ReviewNudgeInput {
  return {
    todayISO: '2026-12-14',
    cycles: [NOV, DEC, JAN, FEB],
    objectives: [
      { id: 'o-nov', cycleId: 'c-nov' },
      { id: 'o-dec', cycleId: 'c-dec' },
      { id: 'o-jan', cycleId: 'c-jan' },
      { id: 'o-feb', cycleId: 'c-feb' },
    ],
    keyResults: [
      { objectiveId: 'o-nov', createdAt: '2026-10-28T09:00:00.000Z' },
      { objectiveId: 'o-dec', createdAt: '2026-11-25T09:00:00.000Z' },
      { objectiveId: 'o-jan', createdAt: '2026-12-20T09:00:00.000Z' },
      { objectiveId: 'o-feb', createdAt: '2027-01-20T09:00:00.000Z' },
    ],
    // The week before last (Nov 30) is reviewed, so last week alone is due.
    reviews: [review('2026-11-30')],
    ...overrides,
  };
}

/** The prompt the slot may show for this input. */
function nudge(i: ReviewNudgeInput, state: Parameters<typeof selectReviewNudge>[2], pinnedToday: boolean) {
  return selectReviewNudge(lastWeekStatus(i), i.todayISO, state, pinnedToday);
}

test.describe('last week', () => {
  test('on an ordinary Monday, last week is due when its cycle had a key result all week', () => {
    const i = input();
    expect(lastWeekStatus(i)).toEqual({ weekStart: '2026-12-07', cycleId: 'c-dec', state: 'due', backlog: false });
    expect(nudge(i, EMPTY_REVIEW_NUDGE_STATE, false))
      .toEqual({ dateISO: '2026-12-14', weekStart: '2026-12-07', variant: 'due' });
  });

  test('on Sunday the current week is not finished yet, so last week is the one before', () => {
    expect(lastWeekStatus(input({ todayISO: '2026-12-13', reviews: [] })))
      .toMatchObject({ weekStart: '2026-11-30', cycleId: 'c-dec', state: 'due' });
  });

  test('a finished review means nothing is due; a draft offers to finish it', () => {
    const reviewed = input({ reviews: [review('2026-11-30'), review('2026-12-07')] });
    expect(lastWeekStatus(reviewed).state).toBe('reviewed');
    expect(nudge(reviewed, EMPTY_REVIEW_NUDGE_STATE, false)).toBeNull();

    const drafted = input({ reviews: [review('2026-11-30'), draft('2026-12-07')] });
    expect(lastWeekStatus(drafted).state).toBe('draft');
    expect(nudge(drafted, EMPTY_REVIEW_NUDGE_STATE, false)?.variant).toBe('draft');
  });

  test('no cycle for last week means nothing is due', () => {
    const i = input({ cycles: [NOV, JAN, FEB] });
    expect(lastWeekStatus(i)).toMatchObject({ weekStart: '2026-12-07', cycleId: null, state: 'not_eligible' });
    expect(nudge(i, EMPTY_REVIEW_NUDGE_STATE, false)).toBeNull();
  });

  test('a key result created after last week began does not make it due; the first full week does', () => {
    // A new user sets up December on Wednesday Dec 9.
    const fresh = { keyResults: [{ objectiveId: 'o-dec', createdAt: '2026-12-09T09:00:00.000Z' }], reviews: [] };
    expect(lastWeekStatus(input({ ...fresh, todayISO: '2026-12-14' })).state).toBe('not_eligible');
    expect(lastWeekStatus(input({ ...fresh, todayISO: '2026-12-21' }))).toMatchObject({
      weekStart: '2026-12-14', state: 'due', backlog: false,
    });
  });

  test('the floor compares local dates: a key result created late on the Monday counts for that week', () => {
    const at = (date: Date) => ({ reviews: [], keyResults: [{ objectiveId: 'o-dec', createdAt: date.toISOString() }] });
    expect(lastWeekStatus(input(at(new Date(2026, 11, 7, 23, 30)))).state).toBe('due');
    expect(lastWeekStatus(input(at(new Date(2026, 11, 8, 0, 30)))).state).toBe('not_eligible');
  });
});

test.describe('backlog wording and month boundaries', () => {
  test('when the week before last was missed too, the prompt still asks for last week, in the backlog wording', () => {
    expect(nudge(input({ reviews: [] }), EMPTY_REVIEW_NUDGE_STATE, false))
      .toEqual({ dateISO: '2026-12-14', weekStart: '2026-12-07', variant: 'backlog' });
    // A draft of the week before last is still not a review.
    expect(nudge(input({ reviews: [draft('2026-11-30')] }), EMPTY_REVIEW_NUDGE_STATE, false)?.variant)
      .toBe('backlog');
    // A draft of last week wins: finishing it is the next step.
    expect(nudge(input({ reviews: [draft('2026-12-07')] }), EMPTY_REVIEW_NUDGE_STATE, false)?.variant)
      .toBe('draft');
  });

  test('reviewing last week clears the backlog wording the following week', () => {
    const i = input({ todayISO: '2026-12-21', reviews: [review('2026-12-07')] });
    expect(lastWeekStatus(i)).toMatchObject({ weekStart: '2026-12-14', state: 'due', backlog: false });
  });

  test('a week belongs to the cycle of its Sunday: Monday Jan 4 2027 reviews the Dec 28 week in January', () => {
    expect(lastWeekStatus(input({ todayISO: '2027-01-04', reviews: [review('2026-12-21')] })))
      .toEqual({ weekStart: '2026-12-28', cycleId: 'c-jan', state: 'due', backlog: false });
  });

  test('on Monday Feb 1 2027, the first day of February, last week closes January', () => {
    const i = input({ todayISO: '2027-02-01', reviews: [review('2027-01-18')] });
    expect(lastWeekStatus(i)).toEqual({ weekStart: '2027-01-25', cycleId: 'c-jan', state: 'due', backlog: false });
  });
});

test.describe('cadence', () => {
  const due = input();

  test('Not this week silences the prompt for that target week only', () => {
    const dismissed = { ...EMPTY_REVIEW_NUDGE_STATE, weekStart: '2026-12-07', dismissed: true };
    expect(nudge(due, dismissed, false)).toBeNull();
    expect(nudge(input({ todayISO: '2026-12-17' }), dismissed, false)).toBeNull();
    // A new last week starts fresh.
    const nextWeek = input({ todayISO: '2026-12-21', reviews: [review('2026-12-07')] });
    expect(nudge(nextWeek, dismissed, false)?.weekStart).toBe('2026-12-14');
  });

  test('an ignored prompt shows on at most two days for a target week, then yields', () => {
    const twice = { ...EMPTY_REVIEW_NUDGE_STATE, weekStart: '2026-12-07', shownOn: ['2026-12-14', '2026-12-15'], shownVariant: 'due' as const };
    expect(nudge(input({ todayISO: '2026-12-15' }), twice, true)?.variant).toBe('due');
    expect(nudge(input({ todayISO: '2026-12-16' }), twice, false)).toBeNull();
    const once = { ...twice, shownOn: ['2026-12-14'] };
    expect(nudge(input({ todayISO: '2026-12-16' }), once, false)?.variant).toBe('due');
  });

  test('a Late review of the week before last only changes the wording; last week stays due', () => {
    const shownBacklog = { ...EMPTY_REVIEW_NUDGE_STATE, weekStart: '2026-12-07', shownOn: ['2026-12-14'], shownVariant: 'backlog' as const };
    const lateReviewed = input({ reviews: [review('2026-11-30')] });
    expect(nudge(lateReviewed, shownBacklog, true)?.variant).toBe('due');
  });

  test('a pinned prompt whose week changes state elsewhere is handled; the next day the draft shows', () => {
    const shownDue = { ...EMPTY_REVIEW_NUDGE_STATE, weekStart: '2026-12-07', shownOn: ['2026-12-14'], shownVariant: 'due' as const };
    const drafted = input({ reviews: [review('2026-11-30'), draft('2026-12-07')] });
    expect(nudge(drafted, shownDue, true)).toBeNull();
    expect(nudge({ ...drafted, todayISO: '2026-12-15' }, shownDue, false)?.variant).toBe('draft');
  });
});

test.describe('stored state', () => {
  test('showing records the day and the variant; a new target week starts fresh but keeps the hidden One change week', () => {
    const nudge = { dateISO: '2026-12-14', weekStart: '2026-12-07', variant: 'due' } as const;
    let s = recordReviewShown(EMPTY_REVIEW_NUDGE_STATE, nudge);
    s = recordReviewShown(s, nudge); // a reload the same day
    expect(s).toEqual({
      v: 1, weekStart: '2026-12-07', shownOn: ['2026-12-14'], shownVariant: 'due', dismissed: false, oneChangeHiddenWeek: null,
    });
    s = recordReviewShown(s, { ...nudge, dateISO: '2026-12-15', variant: 'draft' });
    expect(s.shownOn).toEqual(['2026-12-14', '2026-12-15']);
    expect(s.shownVariant).toBe('draft');
    s = hideOneChange(s, '2026-12-15');
    expect(s.oneChangeHiddenWeek).toBe('2026-12-14');
    s = recordReviewDismissed(s, { dateISO: '2026-12-21', weekStart: '2026-12-14', variant: 'due' });
    expect(s).toEqual({
      v: 1, weekStart: '2026-12-14', shownOn: [], shownVariant: null, dismissed: true, oneChangeHiddenWeek: '2026-12-14',
    });
  });

  test('the stored record round-trips; anything malformed reads as empty', () => {
    const s = {
      v: 1, weekStart: '2026-12-07', shownOn: ['2026-12-14'], shownVariant: 'backlog', dismissed: true, oneChangeHiddenWeek: '2026-12-14',
    };
    expect(parseReviewNudgeState(JSON.stringify(s))).toEqual(s);
    expect(parseReviewNudgeState(null)).toEqual(EMPTY_REVIEW_NUDGE_STATE);
    expect(parseReviewNudgeState('{')).toEqual(EMPTY_REVIEW_NUDGE_STATE);
    expect(parseReviewNudgeState(JSON.stringify({ v: 2 }))).toEqual(EMPTY_REVIEW_NUDGE_STATE);
    expect(parseReviewNudgeState(JSON.stringify({
      v: 1, weekStart: 'soon', shownOn: ['x', '2026-12-14'], shownVariant: 'loud', dismissed: 'yes',
    }))).toEqual({ ...EMPTY_REVIEW_NUDGE_STATE, shownOn: ['2026-12-14'] });
  });
});

test.describe('One change', () => {
  const answered = review('2026-12-07', { prompts: [{ type: 'one_change', answer: '  Block 09:00 before opening Slack.  ' }] });

  test("this week's One change comes from last week's finished review, all week, until hidden", () => {
    expect(activeOneChange([answered], '2026-12-14', EMPTY_REVIEW_NUDGE_STATE)).toBe('Block 09:00 before opening Slack.');
    expect(activeOneChange([answered], '2026-12-20', EMPTY_REVIEW_NUDGE_STATE)).toBe('Block 09:00 before opening Slack.');
    expect(activeOneChange([answered], '2026-12-21', EMPTY_REVIEW_NUDGE_STATE)).toBeNull();
    const hidden = hideOneChange(EMPTY_REVIEW_NUDGE_STATE, '2026-12-16');
    expect(activeOneChange([answered], '2026-12-17', hidden)).toBeNull();
  });

  test('a draft, a blank answer, or a skipped week commits to nothing', () => {
    expect(activeOneChange([{ ...answered, completedAt: undefined }], '2026-12-14', EMPTY_REVIEW_NUDGE_STATE)).toBeNull();
    const blank = review('2026-12-07', { prompts: [{ type: 'one_change', answer: '   ' }] });
    expect(activeOneChange([blank], '2026-12-14', EMPTY_REVIEW_NUDGE_STATE)).toBeNull();
    const older = review('2026-11-30', { prompts: [{ type: 'one_change', answer: 'An older commitment' }] });
    expect(activeOneChange([older], '2026-12-14', EMPTY_REVIEW_NUDGE_STATE)).toBeNull();
  });
});
