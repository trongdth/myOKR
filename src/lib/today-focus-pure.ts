// Pure Today Focus ranking, budget packing, and OPT-A scoring helpers
// shared between desktop UI (`today-focus.ts`) and MCP server.
// Zero Tauri, DOM, or localStorage imports.

import { getDaysUntilDue, getLocalDateString, parseIsoDateParts } from './date-utils';
import type {
  Confidence,
  DailyRecord,
  EisenhowerCategory,
  KeyResult,
  PomodoroSettings,
  PomodoroTask,
  TaskBucket,
} from './domain-types';
import type { PaceStatus } from './pace';

export const DAILY_FOCUS_MINUTES = 320; // 320 minutes — 8 pomodoros @ 40 min/session ceiling

const CATEGORY_RANK: Record<EisenhowerCategory, number> = {
  do: 0,
  decide: 1,
  delegate: 2,
  delete: 3,
};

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

export function getEffectiveTaskShare(budget: number, completedToday = 0): number {
  const maxShare = getMaxTaskBudgetShare(budget);
  const remaining = remainingDailyBudget(budget, completedToday);
  return Math.min(maxShare, Math.max(1, remaining));
}

export function getCompletedPomodorosToday(history: DailyRecord[], now?: Date): number {
  const today = getLocalDateString(now);
  return history.reduce((sum, r) => (r.date === today ? sum + r.completedPomodoros : sum), 0);
}

export function remainingPomodoros(task: PomodoroTask): number {
  if (task.isCompleted) return 0;
  const estimate = task.estimatedPomodoros || 1;
  return Math.max(1, estimate - task.completedPomodoros);
}

export function todaysSlice(task: PomodoroTask, maxShare: number): number {
  return Math.min(remainingPomodoros(task), maxShare);
}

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

export interface ScoreBreakdown {
  total: number;
  eisenhower: number;
  krImpact: number;
  bucketBoost: number;
  deadlineLift: number;
  finishProximity: number;
  categoryRank: number;
  confidenceRank: number;
  paceFallbackStatus: PaceStatus | null;
  daysUntilDue: number | null;
  effectiveDueDays: number | null;
  dueSummary: DueSummary | null;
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
  const krMap = new Map(keyResults.map((kr) => [kr.id, kr]));
  const budget = getDailyPomodoroBudget(settings);
  const excludeSet = new Set(excludeIds);

  const tieKey = new Map<string, number>();

  return tasks
    .filter((t) => !t.isCompleted && t.category !== 'delete' && !excludeSet.has(t.id))
    .map((t) => {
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
  overflow: ScoredTask[];
}

function packByBudget(
  ranked: ScoredTask[],
  remainingBudget: number,
  shareCap: number,
  opts: { maxCards?: number; initial?: ScoredTask[] } = {},
): CapacitySplit {
  const inCapacity = [...(opts.initial ?? [])];
  const pickedIds = new Set(inCapacity.map((t) => t.id));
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

export interface TodayPlan {
  date: string;
  taskIds: string[];
  skippedIds: string[];
}

export interface BuildTodayOptions extends RankOptions {
  completedToday?: number;
}

export function buildTodayList(
  tasks: PomodoroTask[],
  keyResults: KeyResult[],
  settings: PomodoroSettings,
  plan: TodayPlan | null,
  opts: BuildTodayOptions = {},
): { picked: ScoredTask[]; plan: TodayPlan; overflowCount: number } {
  const skippedIds = plan?.skippedIds ?? [];
  const ranked = rankTasks(tasks, keyResults, settings, skippedIds, opts);
  const budget = getDailyPomodoroBudget(settings);
  const remainingBudget = remainingDailyBudget(budget, opts.completedToday);
  const shareCap = getEffectiveTaskShare(budget, opts.completedToday);

  const byId = new Map(ranked.map((t) => [t.id, t]));
  const kept = (plan?.taskIds ?? [])
    .map((id) => byId.get(id))
    .filter((t): t is ScoredTask => !!t && remainingPomodoros(t) > 0);

  const { inCapacity: picked, overflow } = packByBudget(ranked, remainingBudget, shareCap, {
    maxCards: MAX_CARDS,
    initial: kept,
  });

  return {
    picked,
    plan: { date: getLocalDateString(opts.now), taskIds: picked.map((t) => t.id), skippedIds },
    overflowCount: overflow.length,
  };
}
