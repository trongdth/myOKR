/**
 * RFC 0003 weekly review prompt: the pure selector behind the Day plan prompt
 * slot's review prompt, the Current cycle footer, and the One change line.
 *
 * It only ever looks at last week (the Monday to Sunday that ended most
 * recently): older weeks are never a target, they only change the wording.
 * No storage imports, so pure-Node tests pin every rule with fixed dates.
 */
import { getExclusiveCycleForDate } from './cycle-windows';
import { pickMonthCycle } from './month-cycle';
import { addDaysStr, isDateKey, toLocalDateKey } from './pace';
import { commitmentForWeek, weekReviewState, type ReviewWeekLike } from './review-weeks';

export interface ReviewNudgeInput {
  /** Local calendar date, 'YYYY-MM-DD'. */
  todayISO: string;
  cycles: ReadonlyArray<{ id: string; month: number; year: number; createdAt?: string }>;
  objectives: ReadonlyArray<{ id: string; cycleId: string }>;
  keyResults: ReadonlyArray<{ objectiveId: string; createdAt: string }>;
  reviews: readonly ReviewWeekLike[];
}

/**
 * Last week's review status. `not_eligible`: no cycle holds the week, or its
 * cycle had no key result for the whole week (one created on or before its
 * Monday), so nothing is due.
 */
export type LastWeekState = 'reviewed' | 'not_eligible' | 'draft' | 'due';

export interface LastWeekStatus {
  /** Last week's Monday. */
  weekStart: string;
  /** The cycle last week belongs to (the cycle of its Sunday), if it exists. */
  cycleId: string | null;
  state: LastWeekState;
  /** Due, and the week before it is also eligible and not reviewed. */
  backlog: boolean;
}

export type ReviewNudgeVariant = 'due' | 'draft' | 'backlog';

export interface ReviewNudge {
  /** The local date this prompt was computed for; handlers re-check it. */
  dateISO: string;
  weekStart: string;
  variant: ReviewNudgeVariant;
}

/** Device-local `myokr_review_nudge_state`, scoped to one target week. */
export interface ReviewNudgeState {
  v: 1;
  /** The target week (last week's Monday) the rest of the record is about. */
  weekStart: string | null;
  /** Local dates the prompt showed for the target week (at most 2). */
  shownOn: string[];
  /** The variant last shown: a draft started or finished while pinned counts as handled. */
  shownVariant: ReviewNudgeVariant | null;
  /** `Not this week`: silent for the rest of the target week. */
  dismissed: boolean;
  /** The week whose One change line the user hid. */
  oneChangeHiddenWeek: string | null;
}

export const EMPTY_REVIEW_NUDGE_STATE: ReviewNudgeState = {
  v: 1, weekStart: null, shownOn: [], shownVariant: null, dismissed: false, oneChangeHiddenWeek: null,
};

/** The Monday of the week holding this local date. */
export function weekStartOf(dateISO: string): string {
  const dow = new Date(`${dateISO}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  return addDaysStr(dateISO, -((dow + 6) % 7));
}

/** A week belongs to the cycle of its Sunday (the exclusive-week rule in cycle-windows.ts). */
function cycleOfWeek(input: ReviewNudgeInput, weekStart: string): { id: string } | null {
  const [y, m, d] = weekStart.split('-').map(Number);
  const { month, year } = getExclusiveCycleForDate(new Date(y, m - 1, d));
  return pickMonthCycle(input.cycles, month, year, input.objectives);
}

/** The week's cycle had a key result for the whole week. */
function isEligible(input: ReviewNudgeInput, weekStart: string): boolean {
  const cycle = cycleOfWeek(input, weekStart);
  if (!cycle) return false;
  const objectiveIds = new Set(input.objectives.filter(o => o.cycleId === cycle.id).map(o => o.id));
  return input.keyResults.some(kr => objectiveIds.has(kr.objectiveId) && toLocalDateKey(kr.createdAt) <= weekStart);
}

export function lastWeekStatus(input: ReviewNudgeInput): LastWeekStatus {
  const weekStart = addDaysStr(weekStartOf(input.todayISO), -7);
  const cycleId = cycleOfWeek(input, weekStart)?.id ?? null;
  const reviewState = weekReviewState(input.reviews, weekStart);
  let state: LastWeekState;
  if (reviewState === 'reviewed') state = 'reviewed';
  else if (!isEligible(input, weekStart)) state = 'not_eligible';
  else state = reviewState === 'draft' ? 'draft' : 'due';
  const before = addDaysStr(weekStart, -7);
  const backlog = state === 'due'
    && isEligible(input, before)
    && weekReviewState(input.reviews, before) !== 'reviewed';
  return { weekStart, cycleId, state, backlog };
}

/** An ignored prompt shows on at most this many days for one target week. */
const MAX_SHOWN_DAYS = 2;

/**
 * The stored record, scoped to this target week: the same record while the
 * week holds, a fresh one once a new last week comes round (only the hidden
 * One change week carries over).
 */
function stateForTargetWeek(state: ReviewNudgeState, weekStart: string): ReviewNudgeState {
  if (state.weekStart === weekStart) return state;
  return { ...EMPTY_REVIEW_NUDGE_STATE, weekStart, oneChangeHiddenWeek: state.oneChangeHiddenWeek };
}

/** Whether the variant shows a draft; backlog and due differ only in wording. */
function isDraftVariant(variant: ReviewNudgeVariant): boolean {
  return variant === 'draft';
}

/**
 * The review prompt the slot may show today, or null when nothing should show.
 * `pinnedToday`: the slot already showed this prompt today and holds it.
 */
export function selectReviewNudge(
  week: LastWeekStatus,
  todayISO: string,
  state: ReviewNudgeState,
  pinnedToday: boolean,
): ReviewNudge | null {
  if (week.state !== 'due' && week.state !== 'draft') return null;
  const variant: ReviewNudgeVariant = week.state === 'draft' ? 'draft' : week.backlog ? 'backlog' : 'due';
  const s = stateForTargetWeek(state, week.weekStart);
  if (s.dismissed) return null;
  if (pinnedToday) {
    // Last week was drafted or finished elsewhere: done for today. A Late
    // review of an older week only changes the wording (backlog to due).
    if (s.shownVariant !== null && isDraftVariant(s.shownVariant) !== isDraftVariant(variant)) return null;
  } else if (s.shownOn.length >= MAX_SHOWN_DAYS && !s.shownOn.includes(todayISO)) {
    return null;
  }
  return { dateISO: todayISO, weekStart: week.weekStart, variant };
}

// ===== Stored state (device-local `myokr_review_nudge_state`) =====

/** The prompt showed today: remember the day (at most two) and the variant. */
export function recordReviewShown(state: ReviewNudgeState, nudge: ReviewNudge): ReviewNudgeState {
  const s = stateForTargetWeek(state, nudge.weekStart);
  const shownOn = s.shownOn.includes(nudge.dateISO) ? s.shownOn : [...s.shownOn, nudge.dateISO].slice(-MAX_SHOWN_DAYS);
  return { ...s, shownOn, shownVariant: nudge.variant };
}

/** `Not this week`: silent until a new last week comes round. */
export function recordReviewDismissed(state: ReviewNudgeState, nudge: ReviewNudge): ReviewNudgeState {
  return { ...stateForTargetWeek(state, nudge.weekStart), dismissed: true };
}

/** Hide this week's One change line until next week. */
export function hideOneChange(state: ReviewNudgeState, todayISO: string): ReviewNudgeState {
  return { ...state, oneChangeHiddenWeek: weekStartOf(todayISO) };
}

const VARIANTS: readonly ReviewNudgeVariant[] = ['due', 'draft', 'backlog'];

/** Tolerant read: anything malformed or of another version reads as empty. */
export function parseReviewNudgeState(raw: string | null): ReviewNudgeState {
  if (!raw) return EMPTY_REVIEW_NUDGE_STATE;
  try {
    const p = JSON.parse(raw) as Partial<Record<keyof ReviewNudgeState, unknown>>;
    if (!p || p.v !== 1) return EMPTY_REVIEW_NUDGE_STATE;
    const shownOn = Array.isArray(p.shownOn)
      ? [...new Set(p.shownOn.filter(isDateKey))].slice(-MAX_SHOWN_DAYS)
      : [];
    return {
      v: 1,
      weekStart: isDateKey(p.weekStart) ? p.weekStart : null,
      shownOn,
      shownVariant: VARIANTS.includes(p.shownVariant as ReviewNudgeVariant) ? (p.shownVariant as ReviewNudgeVariant) : null,
      dismissed: p.dismissed === true,
      oneChangeHiddenWeek: isDateKey(p.oneChangeHiddenWeek) ? p.oneChangeHiddenWeek : null,
    };
  } catch {
    return EMPTY_REVIEW_NUDGE_STATE;
  }
}

// ===== One change on Day plan =====

/**
 * This week's One change: the answer in last week's finished review (the same
 * rule as the Week at a glance commitment line), unless hidden for this week.
 */
export function activeOneChange(
  reviews: readonly ReviewWeekLike[],
  todayISO: string,
  state: ReviewNudgeState,
): string | null {
  const week = weekStartOf(todayISO);
  if (state.oneChangeHiddenWeek === week) return null;
  return commitmentForWeek(reviews, week);
}
