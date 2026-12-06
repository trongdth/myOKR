// Today Focus — Eisenhower-gated importance + deadline urgency ranking (OPT-A, ADR-0021),
// and a per-day plan locked in localStorage so picks stay stable all day.
import type { PomodoroTask, EisenhowerCategory, PomodoroSettings, TaskBucket } from './pomodoro-storage';
import { getLocalDateString, getDaysUntilDue, parseIsoDateParts } from './pomodoro-storage';
import type { KeyResult, Confidence, OKRCycle } from './okr-storage';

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

function remainingDailyBudget(budget: number, completedToday = 0): number {
  return Math.max(0, budget - Math.max(0, completedToday));
}

export function getMaxTaskBudgetShare(budget: number): number {
  const safeBudget = Math.max(1, budget);
  return Math.min(safeBudget, Math.max(1, Math.floor(safeBudget / 2)));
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

// ===== DAYS LEFT IN CYCLE =====

export function getDaysLeftInCycle(cycle: OKRCycle | null, now: Date = new Date()): number {
  if (!cycle) return 999;
  const lastDay = new Date(cycle.year, cycle.month + 1, 0);
  const todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const lastUtc = Date.UTC(lastDay.getFullYear(), lastDay.getMonth(), lastDay.getDate());
  return Math.max(0, Math.round((lastUtc - todayUtc) / 86_400_000));
}

// ===== DEADLINE FORMATTING =====

export interface DueSummary {
  text: string;
  isRisk: boolean;
}

/**
 * Human-readable deadline label for Plan Day surfaces (`Overdue`, `Due today`,
 * `Due tomorrow`, or `Due Dec 9`). Risk flag is true only for overdue / due
 * today (mapped to `var(--color-risk)` — never amber).
 */
export function formatDueSummary(daysUntilDue: number | null, dueDate?: string): DueSummary | null {
  if (daysUntilDue === null) return null;
  if (daysUntilDue < 0) return { text: 'Overdue', isRisk: true };
  if (daysUntilDue === 0) return { text: 'Due today', isRisk: true };
  if (daysUntilDue === 1) return { text: 'Due tomorrow', isRisk: false };
  const parts = parseIsoDateParts(dueDate);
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
  deadlineLift: number;            // 1.15 * eisenhower * urgency(daysUntilDue, bucket)
  finishProximity: number;         // 0 or 1.5..4.0 when already in progress
  categoryRank: number;            // 0 = Do .. 3 = Delete (tie-breaker)
  confidenceRank: number;          // 0..4 (tie-breaker)
  daysUntilDue: number | null;     // signed local calendar days (<0 overdue, 0 today)
  effectiveDueDays: number | null; // after bounded max-2d lead-time shift (d >= 1)
  daysNeeded: number;              // remainingPomodoros / budget
  daysLeft: number;                // days left in active cycle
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
  daysUntilDue: number | null,
  effectiveDueDays: number | null,
  bucket: TaskBucket,
): number {
  if (daysUntilDue === null || effectiveDueDays === null) return 0;
  if (daysUntilDue >= 0) {
    return UPCOMING_BASE_URGENCY * Math.exp(-UPCOMING_DECAY_RATE * effectiveDueDays);
  }
  const daysOverdue = -daysUntilDue;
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
  daysLeft: number,
  budget: number,
  now: Date = new Date(),
): ScoreBreakdown {
  const safeBudget = Math.max(1, budget);
  const remaining = remainingPomodoros(task);
  const daysNeeded = remaining / safeBudget;

  const category: EisenhowerCategory = task.category ?? 'decide';
  const bucket: TaskBucket = task.bucket ?? 'backlog';
  const confKey: Confidence | 'no_kr' = kr ? kr.confidence : 'no_kr';

  const eisenhower = EISENHOWER_WEIGHT[category];
  const krImpact = KR_IMPACT_WEIGHT[confKey];
  const bucketBoost = BUCKET_BOOST[bucket];

  const daysUntilDue = getDaysUntilDue(task.dueDate, now);
  const effectiveDueDays = computeEffectiveDueDays(daysUntilDue, remaining, safeBudget);
  const urgency = computeDeadlineUrgency(daysUntilDue, effectiveDueDays, bucket);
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
    daysUntilDue,
    effectiveDueDays,
    daysNeeded,
    daysLeft,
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

  if (b.daysUntilDue !== null) {
    if (b.daysUntilDue < 0) {
      const overdue = -b.daysUntilDue;
      reasons.push(`Overdue by ${overdue} day${overdue === 1 ? '' : 's'}`);
    } else if (b.daysUntilDue === 0) {
      reasons.push('Due today');
    } else if (b.daysUntilDue === 1) {
      reasons.push('Due tomorrow');
    } else if (b.daysUntilDue <= 7) {
      reasons.push(`Due in ${b.daysUntilDue} days`);
    }
  }

  if (b.bucketBoost >= BUCKET_BOOST.today) reasons.push('Staged for Today');
  if (b.finishProximity > 0) reasons.push('Already in progress');

  if (b.confidenceRank === 4) reasons.push('KR is off-track');
  else if (b.confidenceRank === 3) reasons.push('KR is at risk');

  return reasons;
}

// ===== RANKING + BUDGET FILL =====

const MAX_CARDS = 5;

export type ScoredTask = PomodoroTask & { _score: ScoreBreakdown };

export interface RankOptions {
  shuffleTies?: boolean;
  now?: Date;
}

export function rankTasks(
  tasks: PomodoroTask[],
  keyResults: KeyResult[],
  cycle: OKRCycle | null,
  settings: PomodoroSettings,
  excludeIds: string[] = [],
  opts: RankOptions = {},
): ScoredTask[] {
  const now = opts.now ?? new Date();
  const krMap = new Map(keyResults.map(kr => [kr.id, kr]));
  const daysLeft = getDaysLeftInCycle(cycle, now);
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
      if (opts.shuffleTies) tieKey.set(t.id, Math.random());
      return { ...t, _score: scoreTask(t, kr, daysLeft, budget, now) };
    })
    .sort((a, b) => {
      if (!opts.shuffleTies) return compareScored(a, b);
      const core = compareCoreRank(a, b);
      if (core !== 0) return core;
      return (tieKey.get(a.id) ?? 0) - (tieKey.get(b.id) ?? 0);
    });
}

// Fill the day in rank order within `remainingBudget`. The top-ranked task is
// always included (its slice is capped at maxShare ≤ budget); lower ranks only
// if their slice fits the remaining capacity.
function fillBudget(
  ranked: ScoredTask[],
  remainingBudget: number,
  maxShare: number,
  alreadyPicked: ScoredTask[] = [],
): ScoredTask[] {
  const picked = [...alreadyPicked];
  const pickedIds = new Set(picked.map(t => t.id));
  let used = picked.reduce((sum, t) => sum + todaysSlice(t, maxShare), 0);

  for (const c of ranked) {
    if (picked.length >= MAX_CARDS) break;
    if (pickedIds.has(c.id)) continue;
    const slice = todaysSlice(c, maxShare);
    if (slice === 0) continue;
    if (picked.length === 0 || slice <= remainingBudget - used) {
      picked.push(c);
      pickedIds.add(c.id);
      used += slice;
    }
  }

  return picked;
}

// ===== PLAN-DAY MODAL SPLIT =====

export interface CapacitySplit {
  inCapacity: ScoredTask[];
  /** Ranked candidates that did not fit the budget — "Add anyway" pool. */
  overflow: ScoredTask[];
}

/**
 * Split ranked candidates at the day's remaining capacity (`budget - completedToday`)
 * for the Plan-day modal. Unlike fillBudget (the dashboard's auto-fill) there is
 * no MAX_CARDS cap — the modal IS the capacity view, so membership is bounded by
 * the remaining pomodoro budget alone. Greedy in rank order: a task joins when
 * its whole slice fits the remaining budget (the first task always joins — its
 * slice is capped at maxShare ≤ budget, mirroring fillBudget); everything else
 * overflows in rank order.
 */
export function splitByCapacity(
  ranked: ScoredTask[],
  budget: number,
  maxShare: number,
  completedToday = 0,
): CapacitySplit {
  const remainingBudget = remainingDailyBudget(budget, completedToday);
  const inCapacity: ScoredTask[] = [];
  const overflow: ScoredTask[] = [];
  let used = 0;
  for (const c of ranked) {
    const slice = todaysSlice(c, maxShare);
    if (slice === 0) continue;
    if (inCapacity.length === 0 || slice <= remainingBudget - used) {
      inCapacity.push(c);
      used += slice;
    } else {
      overflow.push(c);
    }
  }

  return { inCapacity, overflow };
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
  cycle: OKRCycle | null,
  settings: PomodoroSettings,
  plan: TodayPlan | null,
  opts: BuildTodayOptions = {},
): { picked: ScoredTask[]; plan: TodayPlan } {
  const skippedIds = plan?.skippedIds ?? [];
  const ranked = rankTasks(tasks, keyResults, cycle, settings, skippedIds, opts);
  const budget = getDailyPomodoroBudget(settings);
  const maxShare = getMaxTaskBudgetShare(budget);
  const remainingBudget = remainingDailyBudget(budget, opts.completedToday);

  const byId = new Map(ranked.map(t => [t.id, t]));
  const kept = (plan?.taskIds ?? [])
    .map(id => byId.get(id))
    .filter((t): t is ScoredTask => !!t && remainingPomodoros(t) > 0);

  const picked = fillBudget(ranked, remainingBudget, maxShare, kept);

  return {
    picked,
    plan: { date: getLocalDateString(opts.now), taskIds: picked.map(t => t.id), skippedIds },
  };
}
