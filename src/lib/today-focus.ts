// Today Focus — Eisenhower-gated importance + deadline urgency ranking (OPT-A, ADR-0021),
// and a per-day plan locked in localStorage so picks stay stable all day.
import type {
  PomodoroTask,
  EisenhowerCategory,
  PomodoroSettings,
  TaskBucket,
  DailyRecord,
} from './pomodoro-storage';
import { getLocalDateString, getDaysUntilDue, parseIsoDateParts } from './pomodoro-storage';
import type { KeyResult, Confidence } from './okr-storage';
import type { PaceStatus } from './pace';

// ===== CONSTANTS =====

export const DAILY_FOCUS_MINUTES = 320; // 320 minutes — 8 pomodoros @ 40 min/session ceiling

// Lower rank sorts first (tie-breaker & display).
const CATEGORY_RANK: Record<EisenhowerCategory, number> = {
  do: 0,
  decide: 1,
  delegate: 2,
  delete: 3,
};

// OPT-A Eisenhower base weights. Deadline lift scales multiplicatively by this
// weight (`1.15 * E * u`), preserving the non-inversion invariant:
// max(delegate) = 8 + 8 + 10 + 9.2 + 4 = 39.2 < 42.0 = min(do).
const EISENHOWER_WEIGHT: Record<EisenhowerCategory, number> = {
  do: 42,
  decide: 28,
  delegate: 8,
  delete: 0,
};

const CONFIDENCE_RANK: Record<Confidence | 'no_kr', number> = {
  off_track: 4,
  at_risk: 3,
  on_track: 2,
  not_set: 1,
  no_kr: 0,
};

const KR_IMPACT_WEIGHT: Record<Confidence | 'no_kr', number> = {
  off_track: 8,
  at_risk: 5,
  on_track: 2,
  not_set: 1,
  no_kr: 0,
};

// Bounded cycle-pace fallback when a linked KR has Confidence === 'not_set'.
// Strictly capped at 4 (< manual at_risk 5 < off_track 8), preserving ADR-0021's
// max(delegate) = 39.2 < 42.0 = min(do) invariant.
const PACE_FALLBACK_WEIGHT: Record<PaceStatus, number> = {
  at_risk: 4,
  behind_pace: 2.5,
  on_pace: 1,
  ahead_of_pace: 1,
};

function normalizeConfidenceKey(confidence: unknown): Confidence {
  return confidence === 'on_track'
    || confidence === 'at_risk'
    || confidence === 'off_track'
    || confidence === 'not_set'
    ? confidence
    : 'not_set';
}

const BUCKET_BOOST: Record<TaskBucket, number> = {
  today: 10,
  this_week: 5,
  backlog: 0,
};

const DEADLINE_LIFT_FACTOR = 1.15;
const UPCOMING_BASE_URGENCY = 0.85;
const UPCOMING_DECAY_RATE = 0.32;
const FRESH_OVERDUE_PEAK_DAYS = 3;
const OVERDUE_FLOOR = 0.12;
const OVERDUE_DECAY_TAU_DAYS = 14;
const STALE_BACKLOG_OVERDUE_DAYS = 14;
const STALE_BACKLOG_DAMPING = 0.25;
const MAX_LEAD_TIME_SHIFT_DAYS = 2;

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// ===== BUDGET DERIVATION =====

export function getDailyPomodoroBudget(settings: PomodoroSettings): number {
  const focusDuration = Number.isFinite(settings.focusDuration)
    ? Math.max(1, settings.focusDuration)
    : 25;
  return Math.max(1, Math.round(DAILY_FOCUS_MINUTES / focusDuration));
}

export function getMaxTaskBudgetShare(budget: number): number {
  const safeBudget = Math.max(1, budget);
  return Math.min(safeBudget, Math.max(1, Math.floor(safeBudget / 2)));
}

function remainingDailyBudget(budget: number, completedToday = 0): number {
  return Math.max(0, budget - Math.max(0, completedToday));
}

/**
 * Per-task pomodoro cap for the remaining portion of today. Equals
 * `getMaxTaskBudgetShare(budget)` while plenty of budget remains, and scales
 * down to `remainingDailyBudget` (floor 1) when less than one share is left so
 * opening Plan Day mid-day never auto-commits past the daily budget.
 */
export function getEffectiveTaskShare(budget: number, completedToday = 0): number {
  const maxShare = getMaxTaskBudgetShare(budget);
  const remaining = remainingDailyBudget(budget, completedToday);
  return Math.min(maxShare, Math.max(1, remaining));
}

export function getCompletedPomodorosToday(history: DailyRecord[], now?: Date): number {
  const today = getLocalDateString(now);
  return history.find(r => r.date === today)?.completedPomodoros ?? 0;
}

/**
 * Remaining pomodoros to plan for a task. Completed tasks return `0`; open
 * tasks that were reopened at/past their estimate (`completed >= estimated`)
 * still need at least `1` pomodoro so they never vanish from Plan Day.
 */
export function remainingPomodoros(task: PomodoroTask): number {
  if (task.isCompleted) return 0;
  const estimate = task.estimatedPomodoros || 1;
  return Math.max(1, estimate - task.completedPomodoros);
}

export function todaysSlice(task: PomodoroTask, maxShare: number): number {
  return Math.min(remainingPomodoros(task), maxShare);
}

// ===== DEADLINE FORMATTING =====

export interface DueSummary {
  text: string;
  isRisk: boolean;
}

function buildDueSummary(
  daysUntilDue: number | null,
  parts: { month: number; day: number } | null,
): DueSummary | null {
  if (daysUntilDue === null) return null;
  if (daysUntilDue < 0) return { text: 'Overdue', isRisk: true };
  if (daysUntilDue === 0) return { text: 'Due today', isRisk: true };
  if (daysUntilDue === 1) return { text: 'Due tomorrow', isRisk: false };
  if (parts) {
    const monthName = SHORT_MONTHS[parts.month - 1];
    if (monthName) return { text: `Due ${monthName} ${parts.day}`, isRisk: false };
  }
  return { text: `Due in ${daysUntilDue}d`, isRisk: false };
}

// ===== SCORING (OPT-A) =====

export interface ScoreBreakdown {
  total: number;                   // composite OPT-A score (rounded to 0.1)
  eisenhower: number;              // 42 (do) / 28 (decide) / 8 (delegate) / 0 (delete)
  krImpact: number;                // 0..8 from linked KR confidence
  bucketBoost: number;             // 10 (today) / 5 (this_week) / 0 (backlog)
  deadlineLift: number;            // 1.15 * eisenhower * urgency(effectiveDueDays, bucket)
  finishProximity: number;         // 0 or 1.5..4.0 when already in progress
  categoryRank: number;            // 0 = Do .. 3 = Delete (tie-breaker)
  confidenceRank: number;          // 0..4 (tie-breaker)
  paceFallbackStatus: PaceStatus | null; // non-null only when not_set used derived cycle pace
  daysUntilDue: number | null;     // signed local calendar days (<0 overdue, 0 today)
  effectiveDueDays: number | null; // after bounded max-2d lead-time shift (d >= 1)
  dueSummary: DueSummary | null;   // pre-formatted inline label for PlanDayModal & reasons
}

function computeEffectiveDueDays(
  daysUntilDue: number | null,
  remaining: number,
  budget: number,
): number | null {
  if (daysUntilDue === null || daysUntilDue <= 0) return daysUntilDue;
  const fullDaysNeeded = Math.floor(remaining / Math.max(1, budget));
  const leadShift = Math.min(MAX_LEAD_TIME_SHIFT_DAYS, fullDaysNeeded);
  return Math.max(1, daysUntilDue - leadShift);
}

function computeDeadlineUrgency(
  effectiveDueDays: number | null,
  bucket: TaskBucket,
): number {
  if (effectiveDueDays === null) return 0;
  if (effectiveDueDays >= 0) {
    return UPCOMING_BASE_URGENCY * Math.exp(-UPCOMING_DECAY_RATE * effectiveDueDays);
  }
  const daysOverdue = -effectiveDueDays;
  let urgency =
    daysOverdue <= FRESH_OVERDUE_PEAK_DAYS
      ? 1.0
      : OVERDUE_FLOOR + (1 - OVERDUE_FLOOR) * Math.exp(-(daysOverdue - FRESH_OVERDUE_PEAK_DAYS) / OVERDUE_DECAY_TAU_DAYS);
  if (bucket === 'backlog' && daysOverdue > STALE_BACKLOG_OVERDUE_DAYS) {
    urgency *= STALE_BACKLOG_DAMPING;
  }
  return urgency;
}

export function scoreTask(
  task: PomodoroTask,
  kr: KeyResult | undefined,
  budget: number,
  now: Date = new Date(),
  paceStatus?: PaceStatus,
): ScoreBreakdown {
  const safeBudget = Math.max(1, budget);
  const remaining = remainingPomodoros(task);

  const category: EisenhowerCategory = task.category ?? 'decide';
  const bucket: TaskBucket = task.bucket ?? 'backlog';
  const confKey: Confidence | 'no_kr' = kr ? normalizeConfidenceKey(kr.confidence) : 'no_kr';

  const eisenhower = EISENHOWER_WEIGHT[category];
  const validPaceStatus = paceStatus !== undefined
    && Object.prototype.hasOwnProperty.call(PACE_FALLBACK_WEIGHT, paceStatus)
    ? paceStatus
    : undefined;
  const usedPaceFallback = kr !== undefined && confKey === 'not_set' && validPaceStatus !== undefined;
  const krImpact = usedPaceFallback ? PACE_FALLBACK_WEIGHT[validPaceStatus] : KR_IMPACT_WEIGHT[confKey];
  const paceFallbackStatus: PaceStatus | null = usedPaceFallback ? validPaceStatus : null;
  const bucketBoost = BUCKET_BOOST[bucket];

  const dueParts = parseIsoDateParts(task.dueDate);
  const daysUntilDue = dueParts ? getDaysUntilDue(task.dueDate, now) : null;
  const effectiveDueDays = computeEffectiveDueDays(daysUntilDue, remaining, safeBudget);
  const urgency = computeDeadlineUrgency(effectiveDueDays, bucket);
  const rawDeadlineLift = DEADLINE_LIFT_FACTOR * eisenhower * urgency;

  const estimate = task.estimatedPomodoros || 1;
  const progressRatio = Math.min(1, Math.max(0, task.completedPomodoros / estimate));
  const rawFinishProximity =
    task.completedPomodoros > 0 && !task.isCompleted ? 1.5 + 2.5 * progressRatio : 0;

  const deadlineLift = Math.round(rawDeadlineLift * 10) / 10;
  const finishProximity = Math.round(rawFinishProximity * 10) / 10;
  const total = Math.round((eisenhower + krImpact + bucketBoost + rawDeadlineLift + rawFinishProximity) * 10) / 10;

  return {
    total,
    eisenhower,
    krImpact,
    bucketBoost,
    deadlineLift,
    finishProximity,
    categoryRank: CATEGORY_RANK[category],
    confidenceRank: CONFIDENCE_RANK[confKey],
    paceFallbackStatus,
    daysUntilDue,
    effectiveDueDays,
    dueSummary: buildDueSummary(daysUntilDue, dueParts),
  };
}

function compareCoreRank(a: ScoredTask, b: ScoredTask): number {
  if (b._score.total !== a._score.total) return b._score.total - a._score.total;
  const da = a._score.daysUntilDue ?? Infinity;
  const db = b._score.daysUntilDue ?? Infinity;
  if (da !== db) return da - db;
  if (a._score.categoryRank !== b._score.categoryRank) return a._score.categoryRank - b._score.categoryRank;
  if (b._score.confidenceRank !== a._score.confidenceRank) return b._score.confidenceRank - a._score.confidenceRank;
  return 0;
}

function compareScored(a: ScoredTask, b: ScoredTask): number {
  const core = compareCoreRank(a, b);
  if (core !== 0) return core;
  if (b._score.finishProximity !== a._score.finishProximity) {
    return b._score.finishProximity - a._score.finishProximity;
  }
  return a.createdAt.localeCompare(b.createdAt);
}

// ===== HUMANIZED WHY REASONS =====

export function getWhyReasons(b: ScoreBreakdown): string[] {
  const reasons: string[] = [];

  if (b.categoryRank === 0) reasons.push('Top-priority Do task');
  else if (b.categoryRank === 1) reasons.push('Important Decide task');
  else if (b.categoryRank === 2) reasons.push('Delegate task');

  if (b.daysUntilDue !== null && b.daysUntilDue < 0) {
    const overdue = -b.daysUntilDue;
    reasons.push(`Overdue by ${overdue} day${overdue === 1 ? '' : 's'}`);
  } else if (b.dueSummary && b.daysUntilDue !== null && b.daysUntilDue <= 7) {
    reasons.push(b.dueSummary.text);
  }

  if (b.bucketBoost >= BUCKET_BOOST.today) reasons.push('Staged for Today');
  if (b.finishProximity > 0) reasons.push('Already in progress');

  if (b.confidenceRank === 4) reasons.push('KR is off-track');
  else if (b.confidenceRank === 3) reasons.push('KR is at risk');
  else if (b.paceFallbackStatus === 'at_risk') reasons.push('KR at pace risk');
  else if (b.paceFallbackStatus === 'behind_pace') reasons.push('KR behind cycle pace');

  return reasons;
}

// ===== RANKING + BUDGET PACKING =====

const MAX_CARDS = 5;

export type ScoredTask = PomodoroTask & { _score: ScoreBreakdown };

export interface RankOptions {
  shuffleTies?: boolean;
  now?: Date;
  krPaceMap?: ReadonlyMap<string, PaceStatus>;
}

export function rankTasks(
  tasks: PomodoroTask[],
  keyResults: KeyResult[],
  settings: PomodoroSettings,
  excludeIds: string[] = [],
  opts: RankOptions = {},
): ScoredTask[] {
  const now = opts.now ?? new Date();
  const krMap = new Map(keyResults.map(kr => [kr.id, kr]));
  const budget = getDailyPomodoroBudget(settings);
  const excludeSet = new Set(excludeIds);

  // Pre-assign a random tie-break key per task so shuffling is a real shuffle
  // (a random sort comparator is inconsistent across engines). Only used when
  // reshuffling tied tasks on Re-rank.
  const tieKey = new Map<string, number>();

  return tasks
    .filter(t => !t.isCompleted && t.category !== 'delete' && !excludeSet.has(t.id))
    .map(t => {
      const kr = t.keyResultId ? krMap.get(t.keyResultId) : undefined;
      const paceStatus = kr ? opts.krPaceMap?.get(kr.id) : undefined;
      if (opts.shuffleTies) tieKey.set(t.id, Math.random());
      return { ...t, _score: scoreTask(t, kr, budget, now, paceStatus) };
    })
    .sort((a, b) => {
      if (!opts.shuffleTies) return compareScored(a, b);
      const core = compareCoreRank(a, b);
      if (core !== 0) return core;
      return (tieKey.get(a.id) ?? 0) - (tieKey.get(b.id) ?? 0);
    });
}

export interface CapacitySplit {
  inCapacity: ScoredTask[];
  /** Ranked candidates that did not fit the budget — "Add anyway" pool. */
  overflow: ScoredTask[];
}

/**
 * Shared greedy budget packer used by both the dashboard's `buildTodayList`
 * (capped at `MAX_CARDS`, preserving `initial` user-kept tasks) and the
 * Plan-day modal's `splitByCapacity` (budget-bounded only, returning overflow).
 * The first task always enters so the queue is never silently blank.
 */
function packByBudget(
  ranked: ScoredTask[],
  remainingBudget: number,
  shareCap: number,
  opts: { maxCards?: number; initial?: ScoredTask[] } = {},
): CapacitySplit {
  const inCapacity = [...(opts.initial ?? [])];
  const pickedIds = new Set(inCapacity.map(t => t.id));
  const overflow: ScoredTask[] = [];
  let used = inCapacity.reduce((sum, t) => sum + todaysSlice(t, shareCap), 0);

  for (const c of ranked) {
    if (pickedIds.has(c.id)) continue;
    const slice = todaysSlice(c, shareCap);
    if (slice === 0) continue;
    const underCardCap = opts.maxCards === undefined || inCapacity.length < opts.maxCards;
    if (underCardCap && (inCapacity.length === 0 || slice <= remainingBudget - used)) {
      inCapacity.push(c);
      pickedIds.add(c.id);
      used += slice;
    } else {
      overflow.push(c);
    }
  }

  return { inCapacity, overflow };
}

/**
 * Split ranked candidates at the day's remaining capacity (`budget - completedToday`)
 * for the Plan-day modal. Membership is bounded by the remaining pomodoro
 * budget alone (no `MAX_CARDS` cap). When `completedToday < budget`, the task
 * share cap scales to `min(maxShare, remainingBudget)` so the #1 task never
 * auto-commits past the daily budget.
 */
export function splitByCapacity(
  ranked: ScoredTask[],
  budget: number,
  maxShare: number,
  completedToday = 0,
): CapacitySplit {
  const remainingBudget = remainingDailyBudget(budget, completedToday);
  const effectiveShare = Math.min(maxShare, Math.max(1, remainingBudget));
  return packByBudget(ranked, remainingBudget, effectiveShare);
}

// ===== DAILY PLAN PERSISTENCE =====

export interface TodayPlan {
  date: string;
  taskIds: string[];
  skippedIds: string[];
}

const TODAY_PLAN_KEY = 'myokr_today_plan';

export function loadTodayPlan(): TodayPlan | null {
  try {
    const raw = localStorage.getItem(TODAY_PLAN_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw) as Partial<TodayPlan>;
    if (!p || typeof p !== 'object' || p.date !== getLocalDateString()) return null;
    return {
      date: p.date,
      taskIds: Array.isArray(p.taskIds) ? p.taskIds.filter((x): x is string => typeof x === 'string') : [],
      skippedIds: Array.isArray(p.skippedIds) ? p.skippedIds.filter((x): x is string => typeof x === 'string') : [],
    };
  } catch {
    return null;
  }
}

export function saveTodayPlan(plan: TodayPlan): void {
  try {
    localStorage.setItem(TODAY_PLAN_KEY, JSON.stringify(plan));
  } catch (e) {
    console.error('Failed to save today plan', e);
  }
}

export function clearTodayPlan(): void {
  try {
    localStorage.removeItem(TODAY_PLAN_KEY);
  } catch { /* ignore */ }
}

// ===== BUILD TODAY'S LIST =====

export interface BuildTodayOptions extends RankOptions {
  completedToday?: number;
}

// Honor the saved plan's order (dropping tasks that were completed, skipped,
// or re-categorized away), then top up freed budget from the ranked candidates.
export function buildTodayList(
  tasks: PomodoroTask[],
  keyResults: KeyResult[],
  settings: PomodoroSettings,
  plan: TodayPlan | null,
  opts: BuildTodayOptions = {},
): { picked: ScoredTask[]; plan: TodayPlan } {
  const skippedIds = plan?.skippedIds ?? [];
  const ranked = rankTasks(tasks, keyResults, settings, skippedIds, opts);
  const budget = getDailyPomodoroBudget(settings);
  const remainingBudget = remainingDailyBudget(budget, opts.completedToday);
  const shareCap = getEffectiveTaskShare(budget, opts.completedToday);

  const byId = new Map(ranked.map(t => [t.id, t]));
  const kept = (plan?.taskIds ?? [])
    .map(id => byId.get(id))
    .filter((t): t is ScoredTask => !!t && remainingPomodoros(t) > 0);

  const { inCapacity: picked } = packByBudget(ranked, remainingBudget, shareCap, {
    maxCards: MAX_CARDS,
    initial: kept,
  });

  return {
    picked,
    plan: { date: getLocalDateString(opts.now), taskIds: picked.map(t => t.id), skippedIds },
  };
}
