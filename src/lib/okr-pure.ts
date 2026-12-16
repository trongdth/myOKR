// Pure OKR, Habit, Task, and Focus Analytics calculations shared between
// the desktop UI and the read-only MCP server. Zero Tauri, DOM, or storage imports.

import { addDays, getLocalDateString, parseDateKey, parseIsoDateParts } from './date-utils';
import {
  COMPLETION_MODE_META,
  type Confidence,
  type DailyRecord,
  type EisenhowerCategory,
  type Habit,
  type HabitStatus,
  type KeyResult,
  type OKRCycle,
  type Objective,
  type PomodoroTask,
  type TaskBucket,
  type TodoItem,
} from './domain-types';
import { diffDays, toLocalDateKey } from './pace';

// ===== ID GENERATOR =====

export function generateId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

// ===== OKR HELPERS =====

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

export function formatKrSubtitle(
  kr?: KeyResult,
  objective?: Objective,
  fallback = 'No key result linked',
): string {
  if (!kr) return fallback;
  return `${objective ? objective.title + ' → ' : ''}${kr.title}`;
}

export function getMonthName(month: number, year: number): string {
  return `${MONTH_NAMES[month]} ${year}`;
}

export function getMonthLabel(month: number): string {
  return MONTH_NAMES[month];
}

export function cycleDisplayName(cycle: { name?: string; month: number; year: number }): string {
  const name = typeof cycle.name === 'string' ? cycle.name.trim() : '';
  const month = Math.min(11, Math.max(0, Math.floor(cycle.month)));
  if (!name || name === getMonthName(month, cycle.year)) {
    return `${MONTH_NAMES[month]} cycle`;
  }
  return name;
}

export function newMonthCycle(month: number, year: number, now: string, id: string = generateId()): OKRCycle {
  return { id, name: getMonthName(month, year), month, year, isActive: false, createdAt: now };
}

export function cloneGoals(
  sourceObjectives: Objective[],
  sourceKeyResults: KeyResult[],
  targetCycleId: string,
  now: string,
): { objectives: Objective[]; keyResults: KeyResult[] } {
  const objectiveIdMap = new Map<string, string>();
  const objectives: Objective[] = sourceObjectives.map((o) => {
    const newId = generateId();
    objectiveIdMap.set(o.id, newId);
    return {
      id: newId,
      cycleId: targetCycleId,
      title: o.title,
      description: o.description,
      reward: o.reward,
      order: o.order,
      createdAt: now,
    };
  });

  const keyResults: KeyResult[] = sourceKeyResults
    .filter((kr) => objectiveIdMap.has(kr.objectiveId))
    .map((kr) => ({
      id: generateId(),
      objectiveId: objectiveIdMap.get(kr.objectiveId)!,
      title: kr.title,
      targetValue: kr.targetValue,
      currentValue: 0,
      unit: kr.unit,
      confidence: 'not_set',
      completionMode: kr.completionMode,
      order: kr.order,
      createdAt: now,
      updatedAt: now,
      ...(kr.habitId ? { habitId: kr.habitId } : {}),
    }));

  return { objectives, keyResults };
}

export function cloneCycleStructure(
  _source: OKRCycle,
  sourceObjectives: Objective[],
  sourceKeyResults: KeyResult[],
  targetMonth: number,
  targetYear: number,
  sourceCycleId?: string,
): { cycle: OKRCycle; objectives: Objective[]; keyResults: KeyResult[] } {
  const now = new Date().toISOString();
  const cycle = newMonthCycle(targetMonth, targetYear, now);
  const srcId = sourceCycleId ?? _source.id;
  const { objectives, keyResults } = cloneGoals(
    sourceObjectives.filter((o) => o.cycleId === srcId),
    sourceKeyResults,
    cycle.id,
    now,
  );
  return { cycle, objectives, keyResults };
}

export function isTickInCycleMonth(tickStr: string, cycleMonth: number, cycleYear: number): boolean {
  const parts = tickStr.split('-');
  if (parts.length !== 3) return false;
  const year = parseInt(parts[0], 10);
  const month = parseInt(parts[1], 10) - 1;
  return year === cycleYear && month === cycleMonth;
}

export function getEffectiveCurrentValue(
  kr: KeyResult,
  tasks: PomodoroTask[],
  focusDurationMinutes: number = 25,
  habits: Habit[] = [],
  objectives: Objective[] = [],
  cycles: OKRCycle[] = [],
  todayISO: string = getLocalDateString(),
): number {
  if (kr.completionMode === 'manual' || !kr.completionMode) {
    return kr.currentValue;
  }
  if (kr.completionMode === 'habit') {
    if (!kr.habitId) return 0;
    const habit = habits.find((h) => h.id === kr.habitId);
    if (!habit) return 0;
    const objective = objectives.find((o) => o.id === kr.objectiveId);
    if (!objective) return 0;
    const cycle = cycles.find((c) => c.id === objective.cycleId);
    if (!cycle) return 0;
    return habit.ticks.filter((tick) => tick <= todayISO && isTickInCycleMonth(tick, cycle.month, cycle.year)).length;
  }
  const linked = tasks.filter((t) => t.keyResultId === kr.id);
  switch (kr.completionMode) {
    case 'focus_hours': {
      const totalMinutes = linked.reduce((sum, t) => sum + t.completedPomodoros * focusDurationMinutes, 0);
      return Math.round((totalMinutes / 60) * 100) / 100;
    }
    case 'focus_pomodoros':
      return linked.reduce((sum, t) => sum + t.completedPomodoros, 0);
    case 'completed_tasks':
      return linked.filter((t) => t.isCompleted).length;
    default:
      return kr.currentValue;
  }
}

export function getEffectiveCurrentValueAsOf(
  kr: KeyResult,
  tasks: PomodoroTask[],
  history: DailyRecord[],
  endDate: string,
  focusDurationMinutes: number = 25,
  habits: Habit[] = [],
  objectives: Objective[] = [],
  cycles: OKRCycle[] = [],
): number {
  if (kr.completionMode === 'manual' || !kr.completionMode) {
    return kr.currentValue;
  }
  if (kr.completionMode === 'habit') {
    if (!kr.habitId) return 0;
    const habit = habits.find((h) => h.id === kr.habitId);
    if (!habit) return 0;
    const objective = objectives.find((o) => o.id === kr.objectiveId);
    if (!objective) return 0;
    const cycle = cycles.find((c) => c.id === objective.cycleId);
    if (!cycle) return 0;
    return habit.ticks.filter((tick) => tick <= endDate && isTickInCycleMonth(tick, cycle.month, cycle.year)).length;
  }
  const linked = tasks.filter((t) => t.keyResultId === kr.id);
  const linkedIds = new Set(linked.map((t) => t.id));

  switch (kr.completionMode) {
    case 'focus_hours': {
      let count = 0;
      for (const day of history) {
        if (day.date <= endDate) {
          for (const s of day.sessions) {
            if (s.type === 'focus' && s.completed && s.taskId && linkedIds.has(s.taskId)) {
              count++;
            }
          }
        }
      }
      const totalMinutes = count * focusDurationMinutes;
      return Math.round((totalMinutes / 60) * 100) / 100;
    }
    case 'focus_pomodoros': {
      let count = 0;
      for (const day of history) {
        if (day.date <= endDate) {
          for (const s of day.sessions) {
            if (s.type === 'focus' && s.completed && s.taskId && linkedIds.has(s.taskId)) {
              count++;
            }
          }
        }
      }
      return count;
    }
    case 'completed_tasks': {
      const completedLinked = linked.filter((t) =>
        t.isCompleted &&
        t.completedAt &&
        toLocalDateKey(t.completedAt) <= endDate,
      );
      return completedLinked.length;
    }
    default:
      return kr.currentValue;
  }
}

export function computeObjectiveProgress(
  objectiveId: string,
  keyResults: KeyResult[],
  tasks?: PomodoroTask[],
  focusDurationMinutes?: number,
  habits?: Habit[],
  objectives?: Objective[],
  cycles?: OKRCycle[],
): number {
  const krs = keyResults.filter((kr) => kr.objectiveId === objectiveId);
  if (krs.length === 0) return 0;
  const total = krs.reduce((sum, kr) => {
    const current = tasks
      ? getEffectiveCurrentValue(kr, tasks, focusDurationMinutes, habits, objectives, cycles)
      : kr.currentValue;
    const pct = kr.targetValue > 0 ? (current / kr.targetValue) * 100 : 0;
    return sum + Math.min(100, pct);
  }, 0);
  return Math.round(total / krs.length);
}

export function computeOverallProgress(
  objectives: Objective[],
  keyResults: KeyResult[],
  cycleId: string,
  tasks?: PomodoroTask[],
  focusDurationMinutes?: number,
  habits?: Habit[],
  cycles?: OKRCycle[],
): number {
  const cycleObjectives = objectives.filter((o) => o.cycleId === cycleId);
  if (cycleObjectives.length === 0) return 0;
  const total = cycleObjectives.reduce(
    (sum, o) => sum + computeObjectiveProgress(o.id, keyResults, tasks, focusDurationMinutes, habits, objectives, cycles),
    0,
  );
  return Math.round(total / cycleObjectives.length);
}

// ===== HABIT PURE HELPERS =====

export function newHabit(input: { id: string; name: string; now?: string }): Habit {
  const now = input.now ?? new Date().toISOString();
  return { id: input.id, name: input.name, status: 'want_to_form', ticks: [], createdAt: now, updatedAt: now };
}

function diffCalendarDays(a: string, b: string): number {
  return Math.round((parseDateKey(b).getTime() - parseDateKey(a).getTime()) / 86_400_000);
}

export function computeHabitStreaks(ticks: string[], upToDate?: string): { current: number; best: number } {
  const filteredTicks = upToDate ? ticks.filter((t) => t <= upToDate) : ticks;
  if (filteredTicks.length === 0) return { current: 0, best: 0 };
  const sortedTicks = [...new Set(filteredTicks)].sort();

  let best = 0;
  let currentRun = 0;
  let prevKey: string | null = null;

  for (const tickKey of sortedTicks) {
    if (prevKey === null) {
      currentRun = 1;
    } else {
      const diffDaysVal = diffCalendarDays(prevKey, tickKey);
      if (diffDaysVal === 1) {
        currentRun++;
      } else if (diffDaysVal > 1) {
        best = Math.max(best, currentRun);
        currentRun = 1;
      }
    }
    prevKey = tickKey;
  }
  best = Math.max(best, currentRun);

  let current = 1;
  let idx = sortedTicks.length - 1;
  while (idx > 0 && diffCalendarDays(sortedTicks[idx - 1], sortedTicks[idx]) === 1) {
    current++;
    idx--;
  }

  return { current, best };
}

const WEEKDAY_SHORT = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const WEEKDAY_FULL = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

export type HabitCellState = 'completed' | 'pending' | 'future';

export interface HabitWeekDay {
  date: string;
  weekdayLabel: string;
  dayOfMonth: number;
  isToday: boolean;
}

export interface HabitMatrixCell {
  date: string;
  state: HabitCellState;
}

export interface HabitMatrixRow {
  habitId: string;
  name: string;
  status: HabitStatus;
  cells: HabitMatrixCell[];
  ticksInWeek: number;
}

export interface HabitWeekMatrix {
  weekStart: string;
  days: HabitWeekDay[];
  rows: HabitMatrixRow[];
  completed: number;
  scheduled: number;
}

export function buildHabitWeekMatrix(habits: Habit[], weekStart: string, todayStr: string): HabitWeekMatrix {
  const start = parseDateKey(weekStart);
  const days: HabitWeekDay[] = [];
  for (let i = 0; i < 7; i++) {
    const d = addDays(start, i);
    const date = getLocalDateString(d);
    days.push({ date, weekdayLabel: WEEKDAY_SHORT[i], dayOfMonth: d.getDate(), isToday: date === todayStr });
  }

  const weekEnd = getLocalDateString(addDays(start, 6));
  const effectiveWeekEnd = weekEnd < todayStr ? weekEnd : todayStr;
  const rows: HabitMatrixRow[] = habits.map((habit) => {
    // Ignore ticks after todayStr (clock/timezone skew) consistently across UI and MCP.
    const ticked = new Set(habit.ticks.filter((t) => t <= todayStr));
    const cells: HabitMatrixCell[] = days.map((day) => ({
      date: day.date,
      state: day.date > todayStr ? 'future' : ticked.has(day.date) ? 'completed' : 'pending',
    }));
    const ticksInWeek = [...ticked].filter((t) => t >= weekStart && t <= effectiveWeekEnd).length;
    return {
      habitId: habit.id,
      name: habit.name,
      status: habit.status,
      cells,
      ticksInWeek,
    };
  });

  const completed = rows.reduce((n, r) => n + r.cells.filter((c) => c.state === 'completed').length, 0);
  return {
    weekStart,
    days,
    rows,
    completed,
    scheduled: habits.length * 7,
  };
}

export interface HabitAnalyticsPerHabit {
  habitId: string;
  name: string;
  completed: number;
  scheduled: number;
  rate: number;
}

export interface HabitAnalyticsWeakDay {
  dayIndex: number;
  dayLabel: string;
  completed: number;
  scheduled: number;
  rate: number;
}

export interface HabitAnalytics {
  windowStart: string;
  windowEnd: string;
  totalCompleted: number;
  totalScheduled: number;
  overallRate: number;
  trend: number | null;
  perHabit: HabitAnalyticsPerHabit[];
  weakDay: HabitAnalyticsWeakDay | null;
  isEmpty: boolean;
}

export function buildHabitAnalytics(habits: Habit[], todayStr: string, windowDays = 30): HabitAnalytics {
  const today = parseDateKey(todayStr);
  const currentDays: string[] = [];
  const previousDays: string[] = [];
  for (let i = 0; i < windowDays; i++) {
    currentDays.push(getLocalDateString(addDays(today, -(windowDays - 1 - i))));
    previousDays.push(getLocalDateString(addDays(today, -(2 * windowDays - 1 - i))));
  }

  const perHabit: HabitAnalyticsPerHabit[] = [];
  const dayCompleted = new Array<number>(7).fill(0);
  const dayScheduled = new Array<number>(7).fill(0);
  let totalCompleted = 0;
  let totalScheduled = 0;
  let prevCompleted = 0;
  let prevScheduled = 0;

  for (const habit of habits) {
    const ticked = new Set(habit.ticks);
    let startKey = '';
    if (habit.createdAt) {
      const created = new Date(habit.createdAt);
      if (!Number.isNaN(created.getTime())) startKey = getLocalDateString(created);
    }

    let completed = 0;
    let scheduled = 0;
    for (const day of currentDays) {
      if (day < startKey) continue;
      scheduled++;
      if (ticked.has(day)) completed++;
      const dow = (parseDateKey(day).getDay() + 6) % 7;
      dayScheduled[dow]++;
      if (ticked.has(day)) dayCompleted[dow]++;
    }
    perHabit.push({
      habitId: habit.id,
      name: habit.name,
      completed,
      scheduled,
      rate: scheduled === 0 ? 0 : Math.round((100 * completed) / scheduled),
    });
    totalCompleted += completed;
    totalScheduled += scheduled;

    for (const day of previousDays) {
      if (day < startKey) continue;
      prevScheduled++;
      if (ticked.has(day)) prevCompleted++;
    }
  }

  const overallRate = totalScheduled === 0 ? 0 : Math.round((100 * totalCompleted) / totalScheduled);
  const trend =
    totalScheduled > 0 && prevScheduled > 0
      ? Math.round(100 * (totalCompleted / totalScheduled - prevCompleted / prevScheduled))
      : null;

  let weakDay: HabitAnalyticsWeakDay | null = null;
  let bestRate = -1;
  let worstRate = 101;
  let worstIdx = -1;
  for (let i = 0; i < 7; i++) {
    if (dayScheduled[i] === 0) continue;
    const rate = Math.round((100 * dayCompleted[i]) / dayScheduled[i]);
    if (rate > bestRate) bestRate = rate;
    if (rate < worstRate) {
      worstRate = rate;
      worstIdx = i;
    }
  }
  if (worstIdx !== -1 && worstRate < bestRate) {
    weakDay = {
      dayIndex: worstIdx,
      dayLabel: WEEKDAY_FULL[worstIdx],
      completed: dayCompleted[worstIdx],
      scheduled: dayScheduled[worstIdx],
      rate: worstRate,
    };
  }

  return {
    windowStart: currentDays[0],
    windowEnd: todayStr,
    totalCompleted,
    totalScheduled,
    overallRate,
    trend,
    perHabit,
    weakDay,
    isEmpty: totalScheduled === 0,
  };
}

// ===== TASK & POMODORO PURE HELPERS =====

export function applyPomodoroCompletion(task: PomodoroTask, now: string): PomodoroTask {
  const newCompleted = task.completedPomodoros + 1;
  const estimate = task.estimatedPomodoros || 1;
  const justFinished = !task.isCompleted && newCompleted >= estimate;
  return {
    ...task,
    completedPomodoros: newCompleted,
    ...(justFinished ? { isCompleted: true, completedAt: now } : {}),
  };
}

export function resolveSessionEndedAt(
  estimateEndMs: number | null,
  nowMs: number,
  lateThresholdMs: number,
): string {
  if (estimateEndMs !== null && nowMs - estimateEndMs > lateThresholdMs) {
    return new Date(estimateEndMs).toISOString();
  }
  return new Date(nowMs).toISOString();
}

export function displayedPomoCount(
  completedPomodoros: number,
  estimatedPomodoros: number,
  focusInProgress: boolean,
): number {
  const est = Math.max(1, estimatedPomodoros || 1);
  return focusInProgress
    ? Math.max(completedPomodoros, Math.min(completedPomodoros + 1, est))
    : completedPomodoros;
}

export function reorderTodoItems<T extends TodoItem>(todos: T[], movingId: string, targetId: string): T[] {
  if (movingId === targetId) return todos;
  const movingIdx = todos.findIndex((t) => t.id === movingId);
  if (movingIdx === -1) return todos;
  const without = todos.filter((t) => t.id !== movingId);
  const insertIdx = without.findIndex((t) => t.id === targetId);
  if (insertIdx === -1) return todos;
  const next = without.slice();
  next.splice(insertIdx, 0, todos[movingIdx]);
  return next;
}

export function stampUpdatedAt<T extends PomodoroTask>(task: T, now: string): T {
  return { ...task, updatedAt: now };
}

export interface TaskImportanceOptions {
  keyResults?: Array<{ id: string; confidence?: Confidence }>;
  krById?: ReadonlyMap<string, { confidence?: Confidence }>;
  nowDate?: Date;
}

export function computeTaskImportance(task: PomodoroTask, options: TaskImportanceOptions = {}): number {
  const priorityWeightMap: Record<EisenhowerCategory, number> = {
    do: 4,
    decide: 3,
    delegate: 2,
    delete: 1,
  };
  const pWeight = priorityWeightMap[task.category ?? 'decide'] ?? 3;

  let krMultiplier = 1.0;
  if (task.keyResultId) {
    const kr = options.krById
      ? options.krById.get(task.keyResultId)
      : options.keyResults?.find((k) => k.id === task.keyResultId);
    if (kr && kr.confidence) {
      switch (kr.confidence) {
        case 'off_track': krMultiplier = 1.5; break;
        case 'at_risk': krMultiplier = 1.25; break;
        case 'on_track': krMultiplier = 1.0; break;
        default: krMultiplier = 1.0; break;
      }
    }
  }

  let dueMultiplier = 1.0;
  const ref = options.nowDate ?? new Date();
  const parts = parseIsoDateParts(task.dueDate);
  if (parts) {
    const dueUtc = Date.UTC(parts.year, parts.month - 1, parts.day);
    const todayUtc = Date.UTC(ref.getFullYear(), ref.getMonth(), ref.getDate());
    const diff = Math.round((dueUtc - todayUtc) / 86_400_000);
    if (diff <= 0) {
      dueMultiplier = 1.5;
    } else if (diff <= 3) {
      dueMultiplier = 1.3;
    } else if (diff <= 7) {
      dueMultiplier = 1.1;
    }
  }

  let completionProximity = 0;
  if (task.estimatedPomodoros > 0) {
    const ratio = Math.min(1, Math.max(0, task.completedPomodoros / task.estimatedPomodoros));
    completionProximity = ratio * 0.5;
  }

  const bucketMultiplierMap: Record<TaskBucket, number> = {
    today: 1.3,
    this_week: 1.0,
    backlog: 0.7,
  };
  const bMultiplier = bucketMultiplierMap[task.bucket || 'backlog'] ?? 0.7;

  return (pWeight * krMultiplier * dueMultiplier + completionProximity) * bMultiplier;
}

export function computeFocusStreak(
  history: DailyRecord[],
  now: Date = new Date(),
): { current: number; best: number } {
  const focusDays = new Set(
    history.filter((r) => r.completedPomodoros > 0).map((r) => r.date),
  );

  let current = 0;
  const cur = new Date(now);
  while (focusDays.has(getLocalDateString(cur))) {
    current++;
    cur.setDate(cur.getDate() - 1);
  }

  let best = 0;
  let run = 0;
  let prev: string | null = null;
  for (const d of [...focusDays].sort((a, b) => a.localeCompare(b))) {
    if (prev) {
      const [dy, dm, dd] = d.split('-').map(Number);
      const [py, pm, pd] = prev.split('-').map(Number);
      const diff = Math.round(
        (new Date(dy, dm - 1, dd).getTime() - new Date(py, pm - 1, pd).getTime()) / 86_400_000,
      );
      run = diff === 1 ? run + 1 : 1;
    } else {
      run = 1;
    }
    best = Math.max(best, run);
    prev = d;
  }

  return { current, best };
}

export function getTodayRecord(history: DailyRecord[], now: Date = new Date()): DailyRecord {
  const key = getLocalDateString(now);
  return history.find((r) => r.date === key) || {
    date: key,
    completedPomodoros: 0,
    totalFocusMinutes: 0,
    tasksCompleted: 0,
    sessions: [],
  };
}

export function upsertTodayRecord(history: DailyRecord[], record: DailyRecord, now: Date = new Date()): DailyRecord[] {
  const key = getLocalDateString(now);
  const idx = history.findIndex((r) => r.date === key);
  if (idx >= 0) {
    const copy = [...history];
    copy[idx] = record;
    return copy;
  }
  return [...history, record];
}

export function computeWeekTaskPomos(
  history: DailyRecord[],
  weekStart: string,
  weekEnd: string,
): Map<string, number> {
  const m = new Map<string, number>();
  for (const day of history) {
    if (day.date < weekStart || day.date > weekEnd) continue;
    for (const s of day.sessions) {
      if (s.type !== 'focus' || !s.completed || !s.taskId) continue;
      m.set(s.taskId, (m.get(s.taskId) || 0) + 1);
    }
  }
  return m;
}

export function isTaskInCycle(
  task: PomodoroTask,
  krCycle: { month: number; year: number } | undefined,
  activeCycle: { month: number; year: number } | null,
): boolean {
  if (!task.keyResultId) return true;
  if (!activeCycle) return true;
  if (!krCycle) return true;
  const krKey = krCycle.year * 12 + krCycle.month;
  const activeKey = activeCycle.year * 12 + activeCycle.month;
  return krKey <= activeKey;
}

export function buildKrCycleMap(
  keyResults: Array<{ id: string; objectiveId: string }>,
  objectives: Array<{ id: string; cycleId: string }>,
  cycles: Array<{ id: string; month: number; year: number }>,
): Map<string, { month: number; year: number }> {
  const objByKr = new Map(keyResults.map((kr) => [kr.id, kr.objectiveId]));
  const cycleByObj = new Map(objectives.map((o) => [o.id, o.cycleId]));
  const cycleById = new Map(cycles.map((c) => [c.id, c]));
  const map = new Map<string, { month: number; year: number }>();
  for (const kr of keyResults) {
    const cycle = cycleById.get(cycleByObj.get(objByKr.get(kr.id)!) ?? '');
    if (cycle) map.set(kr.id, { month: cycle.month, year: cycle.year });
  }
  return map;
}

export function buildKrCycleIdMap(
  keyResults: Array<{ id: string; objectiveId: string }>,
  objectives: Array<{ id: string; cycleId: string }>,
): Map<string, string> {
  const cycleByObj = new Map(objectives.map((o) => [o.id, o.cycleId]));
  const map = new Map<string, string>();
  for (const kr of keyResults) {
    const cycleId = cycleByObj.get(kr.objectiveId);
    if (cycleId) map.set(kr.id, cycleId);
  }
  return map;
}

// ===== FOCUS BREAKDOWN (Analytics) =====

export interface ObjectiveFocusBreakdownItem {
  id: string;
  title: string;
  count: number;
  pct: number;
}

export interface DormantObjectiveSummary {
  id: string;
  title: string;
  weeks: number;
  daysInactive: number;
}

export interface FocusBreakdownResult {
  objectiveBreakdown: ObjectiveFocusBreakdownItem[];
  unlinkedCount: number;
  totalPeriodSessions: number;
  dormantObjective: DormantObjectiveSummary | null;
}

export function computeFocusBreakdown(input: {
  cycleId: string | null;
  objectives: Objective[];
  keyResults: KeyResult[];
  tasks: PomodoroTask[];
  history: DailyRecord[];
  startDate?: string;
  endDate?: string;
  todayISO: string;
}): FocusBreakdownResult {
  const cycleObjs = (input.cycleId
    ? input.objectives.filter((o) => o.cycleId === input.cycleId)
    : input.objectives
  ).slice().sort((a, b) => a.order - b.order);

  const cycleObjIds = new Set(cycleObjs.map((o) => o.id));
  const objByKr = new Map<string, string>();
  for (const kr of input.keyResults) {
    if (cycleObjIds.has(kr.objectiveId)) {
      objByKr.set(kr.id, kr.objectiveId);
    }
  }
  const taskToObj = new Map<string, string>();
  for (const t of input.tasks) {
    if (t.keyResultId) {
      const objId = objByKr.get(t.keyResultId);
      if (objId) taskToObj.set(t.id, objId);
    }
  }

  const sessionCountsByObj = new Map<string, number>();
  const lastSessionByObj = new Map<string, string>();
  let unlinkedCount = 0;
  let totalPeriodSessions = 0;

  for (const r of input.history) {
    if (!parseIsoDateParts(r.date) || r.date > input.todayISO) continue;
    const inPeriod =
      (!input.startDate || r.date >= input.startDate) &&
      (!input.endDate || r.date <= input.endDate);

    for (const s of r.sessions) {
      if (s.type !== 'focus' || !s.completed) continue;
      const objId = s.taskId ? taskToObj.get(s.taskId) : undefined;
      if (objId) {
        const prev = lastSessionByObj.get(objId);
        if (!prev || r.date > prev) lastSessionByObj.set(objId, r.date);
        if (inPeriod) {
          sessionCountsByObj.set(objId, (sessionCountsByObj.get(objId) ?? 0) + 1);
          totalPeriodSessions++;
        }
      } else if (inPeriod) {
        unlinkedCount++;
        totalPeriodSessions++;
      }
    }
  }

  const objectiveBreakdown: ObjectiveFocusBreakdownItem[] = cycleObjs
    .map((obj) => {
      const count = sessionCountsByObj.get(obj.id) ?? 0;
      const pct = totalPeriodSessions > 0 ? Math.round((count / totalPeriodSessions) * 100) : 0;
      return { id: obj.id, title: obj.title, count, pct, order: obj.order };
    })
    .sort((a, b) => b.count - a.count || a.order - b.order)
    .map(({ id, title, count, pct }) => ({ id, title, count, pct }));

  let dormantObjective: DormantObjectiveSummary | null = null;
  for (const obj of cycleObjs) {
    const lastDate = lastSessionByObj.get(obj.id);
    const refDate = lastDate || toLocalDateKey(obj.createdAt);
    if (!parseIsoDateParts(refDate)) continue;
    const daysInactive = diffDays(refDate, input.todayISO);
    if (daysInactive >= 14) {
      const weeks = Math.max(2, Math.floor(daysInactive / 7));
      if (!dormantObjective || weeks > dormantObjective.weeks) {
        dormantObjective = { id: obj.id, title: obj.title, weeks, daysInactive };
      }
    }
  }

  return {
    objectiveBreakdown,
    unlinkedCount,
    totalPeriodSessions,
    dormantObjective,
  };
}

export { COMPLETION_MODE_META };
