// Today Focus — Eisenhower-gated importance + deadline urgency ranking (OPT-A, ADR-0021),
// and a per-day plan locked in localStorage so picks stay stable all day.
import { getLocalDateString } from './date-utils';
import type { TodayPlan } from './today-focus-pure';

export {
  DAILY_FOCUS_MINUTES,
  getDailyPomodoroBudget,
  getMaxTaskBudgetShare,
  getEffectiveTaskShare,
  getCompletedPomodorosToday,
  remainingPomodoros,
  todaysSlice,
  scoreTask,
  getWhyReasons,
  rankTasks,
  splitByCapacity,
  buildTodayList,
  type DueSummary,
  type ScoreBreakdown,
  type ScoredTask,
  type RankOptions,
  type CapacitySplit,
  type TodayPlan,
  type BuildTodayOptions,
} from './today-focus-pure';

// ===== DAILY PLAN PERSISTENCE =====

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
