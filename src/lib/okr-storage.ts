// OKR storage helpers — Tauri Store plugin
// Uses @tauri-apps/plugin-store for persistent JSON-based storage

import { getAutomergeDoc, updateAutomergeDoc, sanitizeForAutomerge, plainId, type AppState } from './automerge-storage';
import { toLocalDateKey } from './pace';
import { findReviewForWeek, isDraftReview } from './review-weeks';
import { generateId } from './pomodoro-storage';
import type { PomodoroTask, DailyRecord } from './pomodoro-storage';
import { newHabit, type Habit } from './habit-storage';
import { pickMonthCycle } from './month-cycle';

// ===== TYPES =====

export type Confidence = 'on_track' | 'at_risk' | 'off_track' | 'not_set';

export type CompletionMode = 'manual' | 'focus_hours' | 'focus_pomodoros' | 'completed_tasks' | 'habit';

export const COMPLETION_MODE_META: Record<CompletionMode, {
  label: string;
  unit: string;
}> = {
  manual:            { label: 'Manual',           unit: '%' },
  focus_hours:       { label: 'Focus Hours',      unit: 'hours' },
  focus_pomodoros:   { label: 'Pomodoros',        unit: 'pomodoros' },
  completed_tasks:   { label: 'Completed Tasks',  unit: 'tasks' },
  habit:             { label: 'Habit Ticks',      unit: 'ticks' },
};

// Target a new KR starts with when the type is picked (P7 creation form / add-KR row).
export const DEFAULT_KR_TARGET: Record<CompletionMode, number> = {
  manual: 100,
  focus_hours: 10,
  focus_pomodoros: 20,
  completed_tasks: 5,
  habit: 10,
};

// One-line explainer shown under the KR type selector (P7 add-KR row).
export const COMPLETION_MODE_HELPER: Record<CompletionMode, string> = {
  manual: 'Manual — you update the current value yourself, whenever there\'s news.',
  focus_hours: 'Focus Hours counts sessions logged against tasks linked to this key result. Nothing to update by hand.',
  focus_pomodoros: 'Pomodoros counts completed focus sessions on tasks linked to this key result. Nothing to update by hand.',
  completed_tasks: 'Completed Tasks counts tasks linked to this key result that you finish. Nothing to update by hand.',
  habit: 'Habit Ticks counts the ticks of the linked habit. Link a habit after adding if none is set yet.',
};

export const CONFIDENCE_META: Record<Confidence, {
  label: string;
  color: string;
  bgColor: string;
}> = {
  on_track:  { label: 'On Track',  color: '#22c55e', bgColor: 'rgba(34,197,94,0.12)' },
  at_risk:   { label: 'At Risk',   color: '#f43f5e', bgColor: 'rgba(244,63,94,0.12)' },
  off_track: { label: 'Off Track', color: '#ef4444', bgColor: 'rgba(239,68,68,0.12)' },
  not_set:   { label: 'Not Set',   color: '#6b7280', bgColor: 'rgba(107,114,128,0.12)' },
};

export interface OKRCycle {
  id: string;
  name: string;       // e.g. "May 2026"
  month: number;      // 0-11
  year: number;       // e.g. 2026
  isActive: boolean;
  createdAt: string;
}

export interface Objective {
  id: string;
  cycleId: string;
  title: string;
  description?: string;
  reward?: string;
  order: number;
  createdAt: string;
}

export interface KeyResult {
  id: string;
  objectiveId: string;
  title: string;
  targetValue: number;
  currentValue: number;
  unit: string;          // e.g. "projects", "%", "hours"
  confidence: Confidence;
  completionMode: CompletionMode;
  order: number;
  createdAt: string;
  updatedAt: string;
  habitId?: string;
}

export interface ReviewEntry {
  keyResultId: string;
  previousValue: number;
  currentValue: number;
  confidence: Confidence;
  note?: string;
}

export type ReviewPromptType = 'at_risk' | 'mover' | 'one_change' | 'free';

// Structured Reflect prompt (ADR-0019). Stored on WeeklyReview.prompts; the
// legacy free-text `reflection` field remains only for pre-prompts reviews.
export interface ReviewPrompt {
  id: string;
  type: ReviewPromptType;
  keyResultId?: string;
  text: string;
  answer: string;
}

export interface WeeklyReview {
  id: string;
  weekStartDate: string;   // ISO date (Monday)
  weekEndDate: string;     // ISO date (Sunday)
  cycleId: string;
  completedAt?: string;
  entries: ReviewEntry[];
  prompts?: ReviewPrompt[];
  reflection?: string;
  pomodoroStats: {
    totalPomodoros: number;
    totalFocusMinutes: number;
    tasksCompleted: number;
    pomodorosByKeyResult: Record<string, number>;
  };
}

// Week-level review helpers live in the pure review-weeks.ts (shared with the
// Day plan weekly review prompt); re-exported for existing importers.
export { findReviewForWeek, isDraftReview };

// ===== HELPERS =====

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

/**
 * Format a task's KR subtitle as an objective→KR breadcrumb, matching the
 * Today/Focus cards (NowCard, FocusCard, UpNextCard) and the Session Active
 * Task Card. Returns a fallback when the task has no KR link — same copy as
 * TasksView's card subtitle ("No key result linked"). Centralised so the four
 * render sites can't drift apart.
 */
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

/** The month's name alone ("June"), for sentences like "June has no goals yet." */
export function getMonthLabel(month: number): string {
  return MONTH_NAMES[month];
}

/**
 * The display label for a cycle, everywhere in the app: the design format
 * "{Month} cycle" ("May cycle") for default-named cycles; a custom name
 * ("Q3 reset") survives verbatim; an unnamed cycle derives the default.
 */
export function cycleDisplayName(cycle: { name?: string; month: number; year: number }): string {
  const name = typeof cycle.name === 'string' ? cycle.name.trim() : '';
  const month = Math.min(11, Math.max(0, Math.floor(cycle.month)));
  if (!name || name === getMonthName(month, cycle.year)) {
    return `${MONTH_NAMES[month]} cycle`;
  }
  return name;
}

/**
 * The cycle the Plan and Progress screens open on. A month can hold twin cycles
 * (two devices each created it before syncing); `objectives` lets the one that
 * has goals win (month-cycle.ts), and without them the oldest does.
 */
export function resolveCurrentCycle(cycles: OKRCycle[], objectives: readonly { cycleId: string }[] = []): OKRCycle | null {
  if (cycles.length === 0) return null;
  const now = new Date();
  const current = pickMonthCycle(cycles, now.getMonth(), now.getFullYear(), objectives);
  if (current) return current;
  // No cycle for the current calendar month: default to the NEWEST cycle by
  // date. We deliberately do NOT fall back to the `isActive` flag here — it
  // goes stale when cycles are cloned or months pass, which left the Plan
  // group pinned to an old cycle instead of the newest (bug #3).
  const newest = cycles.reduce((latest, c) => (c.year * 12 + c.month) > (latest.year * 12 + latest.month) ? c : latest);
  return pickMonthCycle(cycles, newest.month, newest.year, objectives) ?? newest;
}

export function generateDefaultCycles(): OKRCycle[] {
  const now = new Date();
  const currentMonth = now.getMonth();
  const currentYear = now.getFullYear();

  const nextMonth = currentMonth === 11 ? 0 : currentMonth + 1;
  const nextYear = currentMonth === 11 ? currentYear + 1 : currentYear;

  return [
    {
      id: generateId(),
      name: getMonthName(currentMonth, currentYear),
      month: currentMonth,
      year: currentYear,
      isActive: true,
      createdAt: new Date().toISOString(),
    },
    {
      id: generateId(),
      name: getMonthName(nextMonth, nextYear),
      month: nextMonth,
      year: nextYear,
      isActive: false,
      createdAt: new Date().toISOString(),
    },
  ];
}

/**
 * Copies of a cycle's goals (its objectives and their key results) for another
 * cycle: fresh ids, values reset, confidence reset to 'not_set'. Pure.
 * `sourceObjectives` are the source cycle's own.
 */
export function cloneGoals(
  sourceObjectives: Objective[],
  sourceKeyResults: KeyResult[],
  targetCycleId: string,
  now: string,
): { objectives: Objective[]; keyResults: KeyResult[] } {
  const objectiveIdMap = new Map<string, string>();
  const objectives: Objective[] = sourceObjectives.map(o => {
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
    .filter(kr => objectiveIdMap.has(kr.objectiveId))
    .map(kr => ({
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
      // Keep habit KRs linked to their habit (mobile's clone copies the whole
      // KR); added only when present so no undefined key enters the doc (rule 7).
      ...(kr.habitId ? { habitId: kr.habitId } : {}),
    }));

  return { objectives, keyResults };
}

/**
 * Clone the structure of a source cycle (objectives + KRs) into a new cycle
 * for the given target month/year. Fresh ids; current values reset; confidence
 * reset to 'not_set'. Pure — no storage I/O.
 */
export function cloneCycleStructure(
  source: OKRCycle,
  sourceObjectives: Objective[],
  sourceKeyResults: KeyResult[],
  targetMonth: number,
  targetYear: number,
): { cycle: OKRCycle; objectives: Objective[]; keyResults: KeyResult[] } {
  const now = new Date().toISOString();
  const cycle = newMonthCycle(targetMonth, targetYear, now);
  const { objectives, keyResults } = cloneGoals(
    sourceObjectives.filter(o => o.cycleId === source.id),
    sourceKeyResults,
    cycle.id,
    now,
  );
  return { cycle, objectives, keyResults };
}

/** A new, empty cycle for a calendar month. */
export function newMonthCycle(month: number, year: number, now: string, id: string = generateId()): OKRCycle {
  return { id, name: getMonthName(month, year), month, year, isActive: false, createdAt: now };
}

export function isTickInCycleMonth(tickStr: string, cycleMonth: number, cycleYear: number): boolean {
  const parts = tickStr.split('-');
  if (parts.length !== 3) return false;
  const year = parseInt(parts[0], 10);
  const month = parseInt(parts[1], 10) - 1; // 0-indexed month
  return year === cycleYear && month === cycleMonth;
}

export function getEffectiveCurrentValue(
  kr: KeyResult,
  tasks: PomodoroTask[],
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
    const habit = habits.find(h => h.id === kr.habitId);
    if (!habit) return 0;
    const objective = objectives.find(o => o.id === kr.objectiveId);
    if (!objective) return 0;
    const cycle = cycles.find(c => c.id === objective.cycleId);
    if (!cycle) return 0;
    return habit.ticks.filter(tick => isTickInCycleMonth(tick, cycle.month, cycle.year)).length;
  }
  const linked = tasks.filter(t => t.keyResultId === kr.id);
  switch (kr.completionMode) {
    case 'focus_hours': {
      const totalMinutes = linked.reduce((sum, t) => sum + t.completedPomodoros * focusDurationMinutes, 0);
      return Math.round((totalMinutes / 60) * 100) / 100;
    }
    case 'focus_pomodoros':
      return linked.reduce((sum, t) => sum + t.completedPomodoros, 0);
    case 'completed_tasks':
      return linked.filter(t => t.isCompleted).length;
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
    const habit = habits.find(h => h.id === kr.habitId);
    if (!habit) return 0;
    const objective = objectives.find(o => o.id === kr.objectiveId);
    if (!objective) return 0;
    const cycle = cycles.find(c => c.id === objective.cycleId);
    if (!cycle) return 0;
    return habit.ticks.filter(tick => tick <= endDate && isTickInCycleMonth(tick, cycle.month, cycle.year)).length;
  }
  const linked = tasks.filter(t => t.keyResultId === kr.id);
  const linkedIds = new Set(linked.map(t => t.id));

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
      const completedLinked = linked.filter(t => 
        t.isCompleted && 
        t.completedAt && 
        toLocalDateKey(t.completedAt) <= endDate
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
  const krs = keyResults.filter(kr => kr.objectiveId === objectiveId);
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
  const cycleObjectives = objectives.filter(o => o.cycleId === cycleId);
  if (cycleObjectives.length === 0) return 0;
  const total = cycleObjectives.reduce(
    (sum, o) => sum + computeObjectiveProgress(o.id, keyResults, tasks, focusDurationMinutes, habits, objectives, cycles),
    0,
  );
  return Math.round(total / cycleObjectives.length);
}

/** Returns the Monday of the current ISO week */
export function getCurrentWeekStart(): string {
  const d = new Date();
  const day = d.getDay();
  const diff = d.getDate() - day + (day === 0 ? -6 : 1); // Monday
  const monday = new Date(d.setDate(diff));
  const yyyy = monday.getFullYear();
  const mm = String(monday.getMonth() + 1).padStart(2, '0');
  const dd = String(monday.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

export function getCurrentWeekEnd(): string {
  const d = new Date();
  const day = d.getDay();
  const diff = d.getDate() - day + (day === 0 ? 0 : 7); // Sunday
  const sunday = new Date(d.setDate(diff));
  const yyyy = sunday.getFullYear();
  const mm = String(sunday.getMonth() + 1).padStart(2, '0');
  const dd = String(sunday.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/** Returns a list of recent Monday dates (YYYY-MM-DD) */
export function getRecentMondays(count: number = 6): string[] {
  const currentMonday = new Date(getCurrentWeekStart());
  const mondays: string[] = [];
  for (let i = 0; i < count; i++) {
    const d = new Date(currentMonday);
    d.setUTCDate(d.getUTCDate() - i * 7);
    mondays.push(d.toISOString().slice(0, 10));
  }
  return mondays;
}

/** Returns all Mondays (latest first) whose weeks overlap with the given cycle */
export function getMondaysForCycle(cycle: { month: number; year: number }): string[] {
  const safeMonth = typeof cycle.month === 'number' && Number.isFinite(cycle.month)
    ? Math.min(11, Math.max(0, Math.floor(cycle.month)))
    : new Date().getMonth();
  const safeYear = typeof cycle.year === 'number' && Number.isFinite(cycle.year)
    ? Math.min(2100, Math.max(1970, Math.floor(cycle.year)))
    : new Date().getFullYear();

  const firstDay = new Date(Date.UTC(safeYear, safeMonth, 1));
  if (isNaN(firstDay.getTime())) {
    return [];
  }
  const day = firstDay.getUTCDay();
  const diff = day === 0 ? -6 : 1 - day;
  const firstMonday = new Date(firstDay);
  firstMonday.setUTCDate(firstMonday.getUTCDate() + diff);

  const mondays: string[] = [];
  const current = new Date(firstMonday);

  const mm = String(safeMonth + 1).padStart(2, '0');
  const monthStart = `${safeYear}-${mm}-01`;
  const lastDayVal = new Date(Date.UTC(safeYear, safeMonth + 1, 0)).getUTCDate();
  const monthEnd = `${safeYear}-${mm}-${String(lastDayVal).padStart(2, '0')}`;

  let maxWeeks = 10;
  while (maxWeeks-- > 0) {
    const weekStartStr = current.toISOString().slice(0, 10);
    const weekEndStr = getWeekEndFromStart(weekStartStr);

    if (weekStartStr <= monthEnd && weekEndStr >= monthStart) {
      mondays.push(weekStartStr);
    } else if (weekStartStr > monthEnd) {
      break;
    }
    current.setUTCDate(current.getUTCDate() + 7);
  }

  return mondays.reverse();
}

/** Returns the Sunday (YYYY-MM-DD) for a given Monday start date */
export function getWeekEndFromStart(startDate: string): string {
  const d = new Date(startDate);
  d.setUTCDate(d.getUTCDate() + 6);
  return d.toISOString().slice(0, 10);
}

// ===== TAURI STORE =====

// ===== STORE REMOVED IN FAVOR OF AUTOMERGE =====

// ===== NORMALIZATION (untrusted synced/imported state → safe app data) =====
export const CONFIDENCE_VALUES: readonly Confidence[] = ['on_track', 'at_risk', 'off_track', 'not_set'];
const COMPLETION_MODE_VALUES: readonly CompletionMode[] = ['manual', 'focus_hours', 'focus_pomodoros', 'completed_tasks', 'habit'];

function finiteNumber(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

export function normalizeCycle(c: unknown): OKRCycle | null {
  if (!c || typeof c !== 'object') return null;
  const plainC = JSON.parse(JSON.stringify(c));
  const cy = plainC as Record<string, unknown>;
  const now = new Date();
  const rawMonth = cy.month;
  const rawYear = cy.year;
  const month = typeof rawMonth === 'number' && Number.isFinite(rawMonth)
    ? Math.min(11, Math.max(0, Math.floor(rawMonth)))
    : now.getMonth();
  const year = typeof rawYear === 'number' && Number.isFinite(rawYear)
    ? Math.min(2100, Math.max(1970, Math.floor(rawYear)))
    : now.getFullYear();

  return {
    ...(cy as unknown as OKRCycle),
    id: typeof cy.id === 'string' && cy.id.trim() ? cy.id : crypto.randomUUID(),
    name: typeof cy.name === 'string' ? cy.name : 'Untitled Cycle',
    month,
    year,
    isActive: Boolean(cy.isActive),
  };
}

export function normalizeObjective(o: unknown): Objective | null {
  if (!o || typeof o !== 'object') return null;
  const plainO = JSON.parse(JSON.stringify(o));
  const ob = plainO as Record<string, unknown>;
  return {
    ...(ob as unknown as Objective),
    id: typeof ob.id === 'string' && ob.id.trim() ? ob.id : crypto.randomUUID(),
    cycleId: typeof ob.cycleId === 'string' ? ob.cycleId : '',
    title: typeof ob.title === 'string' ? ob.title : '',
    order: finiteNumber(ob.order, 0),
  };
}

function normalizeKeyResult(k: unknown): KeyResult | null {
  if (!k || typeof k !== 'object') return null;
  const plainK = JSON.parse(JSON.stringify(k));
  const kr = plainK as Record<string, unknown>;
  const confidence = kr.confidence as unknown;
  const mode = kr.completionMode as unknown;
  const normalized: KeyResult = {
    ...(kr as unknown as KeyResult),
    title: typeof kr.title === 'string' ? kr.title : '',
    targetValue: finiteNumber(kr.targetValue, 0),
    currentValue: finiteNumber(kr.currentValue, 0),
    order: finiteNumber(kr.order, 0),
    confidence: CONFIDENCE_VALUES.includes(confidence as Confidence) ? (confidence as Confidence) : 'not_set',
    completionMode: COMPLETION_MODE_VALUES.includes(mode as CompletionMode) ? (mode as CompletionMode) : 'manual',
  };
  if (typeof kr.habitId === 'string') {
    normalized.habitId = kr.habitId;
  }
  return normalized;
}

function normalizeReviewEntry(e: unknown): ReviewEntry | null {
  if (!e || typeof e !== 'object') return null;
  const plainE = JSON.parse(JSON.stringify(e));
  const en = plainE as Record<string, unknown>;
  const confidence = en.confidence as unknown;
  const entry: ReviewEntry = {
    keyResultId: typeof en.keyResultId === 'string' ? en.keyResultId : '',
    previousValue: finiteNumber(en.previousValue, 0),
    currentValue: finiteNumber(en.currentValue, 0),
    confidence: CONFIDENCE_VALUES.includes(confidence as Confidence) ? (confidence as Confidence) : 'not_set',
  };
  if (typeof en.note === 'string') entry.note = en.note;
  return entry;
}

const REVIEW_PROMPT_TYPES: ReviewPromptType[] = ['at_risk', 'mover', 'one_change', 'free'];

function normalizeReviewPrompt(p: unknown): ReviewPrompt | null {
  if (!p || typeof p !== 'object') return null;
  const plainP = JSON.parse(JSON.stringify(p)) as Record<string, unknown>;
  const prompt: ReviewPrompt = {
    id: typeof plainP.id === 'string' ? plainP.id : '',
    type: REVIEW_PROMPT_TYPES.includes(plainP.type as ReviewPromptType) ? (plainP.type as ReviewPromptType) : 'free',
    text: typeof plainP.text === 'string' ? plainP.text : '',
    answer: typeof plainP.answer === 'string' ? plainP.answer : '',
  };
  if (typeof plainP.keyResultId === 'string' && plainP.keyResultId) prompt.keyResultId = plainP.keyResultId;
  return prompt;
}

function normalizeReview(r: unknown): WeeklyReview | null {
  if (!r || typeof r !== 'object') return null;
  const plainR = JSON.parse(JSON.stringify(r));
  const rv = plainR as Record<string, unknown>;
  const ps = rv.pomodoroStats && typeof rv.pomodoroStats === 'object' ? (rv.pomodoroStats as Record<string, unknown>) : {};
  const rawPbyKr = ps.pomodorosByKeyResult && typeof ps.pomodorosByKeyResult === 'object' ? ps.pomodorosByKeyResult as Record<string, unknown> : {};
  const pbyKr: Record<string, number> = {};
  for (const [k, v] of Object.entries(rawPbyKr)) {
    pbyKr[k] = finiteNumber(v, 0);
  }
  const normalized: WeeklyReview = {
    ...(rv as unknown as WeeklyReview),
    entries: Array.isArray(rv.entries) ? rv.entries.map(normalizeReviewEntry).filter((e): e is ReviewEntry => e !== null) : [],
    pomodoroStats: {
      totalPomodoros: finiteNumber(ps.totalPomodoros, 0),
      totalFocusMinutes: finiteNumber(ps.totalFocusMinutes, 0),
      tasksCompleted: finiteNumber(ps.tasksCompleted, 0),
      pomodorosByKeyResult: pbyKr,
    },
  };
  // A corrupt/legacy non-array `prompts` must not leak through the `...rv`
  // spread — the type promises ReviewPrompt[] | undefined and callers call
  // .find/.length on it.
  if (Array.isArray(rv.prompts)) {
    normalized.prompts = rv.prompts.map(normalizeReviewPrompt).filter((p): p is ReviewPrompt => p !== null);
  } else {
    delete normalized.prompts;
  }
  return normalized;
}

// ===== CYCLES =====

export async function loadCycles(): Promise<OKRCycle[]> {
  try {
    const doc = await getAutomergeDoc();
    const cycles = Array.isArray(doc.cycles)
      ? doc.cycles.map(normalizeCycle).filter((c): c is OKRCycle => c !== null)
      : [];
    return JSON.parse(JSON.stringify(cycles));
  } catch {
    return [];
  }
}

export async function saveCycles(cycles: OKRCycle[]): Promise<void> {
  await updateAutomergeDoc('Update cycles', (d) => {
    d.cycles = sanitizeForAutomerge(cycles);
  });
}

export async function getActiveCycle(): Promise<OKRCycle | null> {
  const [cycles, objectives] = await Promise.all([loadCycles(), loadObjectives()]);
  return resolveCurrentCycle(cycles, objectives);
}

/**
 * The cycles, seeding this month's and next month's when there are none yet.
 * The check is repeated inside the write (a sync may have brought cycles in), and
 * the defaults are pushed into the list in place, never assigned over it (rule 11).
 */
export async function ensureCyclesExist(): Promise<OKRCycle[]> {
  const existing = await loadCycles();
  if (existing.length > 0) return existing;
  await updateAutomergeDoc('Ensure cycles', (d) => {
    if (Array.isArray(d.cycles) && d.cycles.length > 0) return;
    const defaults = sanitizeForAutomerge(generateDefaultCycles());
    if (Array.isArray(d.cycles)) d.cycles.push(...defaults);
    else d.cycles = defaults;
  });
  return loadCycles();
}

// ===== OBJECTIVES =====

export async function loadObjectives(): Promise<Objective[]> {
  try {
    const doc = await getAutomergeDoc();
    const objs = Array.isArray(doc.objectives)
      ? doc.objectives.map(normalizeObjective).filter((o): o is Objective => o !== null)
      : [];
    return JSON.parse(JSON.stringify(objs));
  } catch {
    return [];
  }
}

export async function saveObjectives(objectives: Objective[]): Promise<void> {
  await updateAutomergeDoc('Update objectives', (d) => {
    d.objectives = sanitizeForAutomerge(objectives);
  });
}

// ===== KEY RESULTS =====

export async function loadKeyResults(): Promise<KeyResult[]> {
  try {
    const doc = await getAutomergeDoc();
    const krs = Array.isArray(doc.keyResults) ? doc.keyResults.map(normalizeKeyResult).filter((k): k is KeyResult => k !== null) : [];
    return JSON.parse(JSON.stringify(krs));
  } catch {
    return [];
  }
}

export async function saveKeyResults(keyResults: KeyResult[]): Promise<void> {
  await updateAutomergeDoc('Update keyResults', (d) => {
    d.keyResults = sanitizeForAutomerge(keyResults);
  });
}

// ===== IN-PLACE WRITERS (persistence rule 11) =====
// Creating a cycle, a goal or a key result pushes onto the root list inside one
// updateAutomergeDoc. Overwriting the list from component state would orphan
// whatever another device pushed to it in place. Each writer decides inside its
// callback, from the doc and not from the caller's state: it finds or creates the
// month's cycle, aborts (null / 'source-missing') when something it was told about
// is gone, and skips an id that is already stored, so a retry adds nothing. It
// returns what the lists hold afterwards, for callers that mirror them in state.

type OkrList = 'cycles' | 'objectives' | 'keyResults' | 'habits';

/** The root list, created only when absent. */
function listOf(d: AppState, key: OkrList): unknown[] {
  const doc = d as unknown as Record<OkrList, unknown[] | undefined>;
  if (!Array.isArray(doc[key])) doc[key] = [];
  return doc[key]!;
}

/** The doc's list as the loaders return it: plain, normalized (they also read the ImmutableStrings mobile writes). */
function plainList<T>(list: unknown, normalize: (x: unknown) => T | null): T[] {
  return Array.isArray(list) ? list.map(normalize).filter((x): x is T => x !== null) : [];
}

// The readers always give an id-less element an invented one, so the screens can show it. A writer
// must not act on an id the doc does not hold (an objective filed under a cycle that is not there),
// so these skip elements with no real id. The id is judged the way the readers see it (plainId): one the
// phone wrote is an ImmutableString, not a string, and is just as real.
const hasRealId = (x: unknown): boolean => plainId(x).trim() !== '';
const storedCycles = (d: AppState) => plainList(d.cycles, x => (hasRealId(x) ? normalizeCycle(x) : null));
// Which cycle of a month has goals is decided the way the screens see it: an objective with no usable id still
// shows (the readers invent an id), so it still counts for its cycle. Only finding something BY id uses the strict list.
const objectiveRefs = (d: AppState) => plainList(d.objectives, normalizeObjective);
const storedObjectives = (d: AppState) => plainList(d.objectives, x => (hasRealId(x) ? normalizeObjective(x) : null));
const storedKeyResults = (d: AppState) => plainList(d.keyResults, normalizeKeyResult);

/** What the caller asks for: the goal of a month, an objective with its first key result. */
export interface NewGoal {
  /** Chosen once by the caller, so a retry finds its own goal and adds nothing. */
  objectiveId?: string;
  keyResultId?: string;
  habitId?: string;
  objective: { title: string; reward?: string };
  keyResult: { title: string; mode: CompletionMode; targetValue: number; currentValue?: number };
  /** Habit key results: creates the habit and links it, in the same write. */
  habit?: { name: string };
}

export interface GoalWrite {
  cycle: OKRCycle;
  cycleCreated: boolean;
  objective: Objective;
  keyResult: KeyResult;
  habit: Habit | null;
  cycles: OKRCycle[];
  objectives: Objective[];
  keyResults: KeyResult[];
}

/**
 * Create an objective with its first key result (and, for a habit key result,
 * its habit) in one write. The target is a cycle by id (null when it was deleted
 * elsewhere) or a month, whose cycle is found or created (twins: month-cycle.ts).
 */
export async function createGoal(
  target: { cycleId: string } | { month: number; year: number },
  goal: NewGoal,
  now: string = new Date().toISOString(),
): Promise<GoalWrite | null> {
  const objectiveId = goal.objectiveId ?? generateId();
  const keyResultId = goal.keyResultId ?? generateId();
  const habitId = goal.habitId ?? (goal.habit ? generateId() : undefined);
  const out: { value: GoalWrite | null } = { value: null };

  await updateAutomergeDoc('Create goal', (d) => {
    const cycles = storedCycles(d);
    const objectives = storedObjectives(d);
    const keyResults = storedKeyResults(d);

    // Each piece is added only when it is not stored yet, so a retry (or a merge that kept some
    // of an earlier attempt) adds nothing twice.
    const storedObjective = objectives.find(o => o.id === objectiveId);
    const storedKr = keyResults.find(k => k.id === keyResultId);

    let cycle: OKRCycle | undefined;
    let cycleCreated = false;
    if (storedObjective) {
      cycle = cycles.find(c => c.id === storedObjective.cycleId);
      if (!cycle) return; // its cycle was deleted elsewhere
    } else if ('cycleId' in target) {
      cycle = cycles.find(c => c.id === target.cycleId);
      if (!cycle) return; // deleted elsewhere
    } else {
      cycle = pickMonthCycle(cycles, target.month, target.year, objectiveRefs(d)) ?? undefined;
      if (!cycle) {
        cycle = newMonthCycle(target.month, target.year, now);
        listOf(d, 'cycles').push(sanitizeForAutomerge(cycle));
        cycleCreated = true;
      }
    }

    let objective = storedObjective;
    if (!objective) {
      const order = Math.max(-1, ...objectives.filter(o => o.cycleId === cycle!.id).map(o => o.order)) + 1;
      objective = {
        id: objectiveId,
        cycleId: cycle.id,
        title: goal.objective.title,
        ...(goal.objective.reward ? { reward: goal.objective.reward } : {}),
        order,
        createdAt: now,
      };
      listOf(d, 'objectives').push(sanitizeForAutomerge(objective));
    }

    let keyResult = storedKr;
    if (!keyResult) {
      keyResult = {
        id: keyResultId,
        objectiveId,
        title: goal.keyResult.title,
        targetValue: goal.keyResult.targetValue,
        currentValue: goal.keyResult.currentValue ?? 0,
        unit: COMPLETION_MODE_META[goal.keyResult.mode].unit,
        confidence: 'not_set',
        completionMode: goal.keyResult.mode,
        order: 0,
        createdAt: now,
        updatedAt: now,
        ...(habitId ? { habitId } : {}),
      };
      listOf(d, 'keyResults').push(sanitizeForAutomerge(keyResult));
    }

    let habit: Habit | null = null;
    if (habitId) {
      const habits = listOf(d, 'habits') as Array<{ id?: string } | null>;
      const storedHabit = habits.find(h => plainId(h) === habitId);
      if (storedHabit) {
        habit = JSON.parse(JSON.stringify(storedHabit));
      } else if (goal.habit) {
        habit = newHabit({ id: habitId, name: goal.habit.name, now });
        habits.push(sanitizeForAutomerge(habit));
      }
    }

    // What the doc holds now: what it held, plus what was just pushed (no second read of every list).
    out.value = {
      cycle, cycleCreated, objective, keyResult, habit,
      cycles: cycleCreated ? [...cycles, cycle] : cycles,
      objectives: storedObjective ? objectives : [...objectives, objective],
      keyResults: storedKr ? keyResults : [...keyResults, keyResult],
    };
  });
  return out.value;
}

/**
 * Add a key result to an existing objective. Returns the key results afterwards,
 * or null when its objective was deleted elsewhere. An id that is stored is not added twice.
 */
export async function appendKeyResult(kr: KeyResult): Promise<KeyResult[] | null> {
  const out: { value: KeyResult[] | null } = { value: null };
  await updateAutomergeDoc('Add key result', (d) => {
    if (!storedObjectives(d).some(o => o.id === kr.objectiveId)) return;
    const keyResults = storedKeyResults(d);
    if (keyResults.some(k => k.id === kr.id)) {
      out.value = keyResults;
      return;
    }
    listOf(d, 'keyResults').push(sanitizeForAutomerge(kr));
    out.value = [...keyResults, kr];
  });
  return out.value;
}

/**
 * The cycle of a calendar month: the existing one (twins: month-cycle.ts), else
 * a new one with `opts.id` or a fresh id. `created` says which.
 */
export async function ensureCycleForMonth(
  month: number,
  year: number,
  opts: { id?: string; now?: string } = {},
): Promise<{ cycle: OKRCycle; created: boolean; cycles: OKRCycle[] }> {
  const out: { value: { cycle: OKRCycle; created: boolean; cycles: OKRCycle[] } | null } = { value: null };
  await updateAutomergeDoc('Ensure cycle for month', (d) => {
    const cycles = storedCycles(d);
    const existing = pickMonthCycle(cycles, month, year, objectiveRefs(d));
    if (existing) {
      out.value = { cycle: existing, created: false, cycles };
      return;
    }
    const cycle = newMonthCycle(month, year, opts.now ?? new Date().toISOString(), opts.id);
    listOf(d, 'cycles').push(sanitizeForAutomerge(cycle));
    out.value = { cycle, created: true, cycles: [...cycles, cycle] };
  });
  return out.value!;
}

export type GoalsCopy =
  | { status: 'source-missing' }
  /**
   * Nothing was written: the month already has goals ('has-goals'), or the source has none left to
   * copy ('nothing-to-copy'). `cycle` is the month's cycle, if it has one.
   */
  | { status: 'refused'; reason: 'has-goals' | 'nothing-to-copy'; cycle: OKRCycle | null }
  | {
      status: 'copied';
      cycle: OKRCycle;
      cycleCreated: boolean;
      copied: number;
      cycles: OKRCycle[];
      objectives: Objective[];
      keyResults: KeyResult[];
    };

/**
 * Push a cloned cycle's goals into the month's cycle: an existing empty cycle is
 * reused (the clone's own is dropped), a month that already has goals is refused.
 * Runs inside a change.
 */
function writeClonedGoals(d: AppState, built: { cycle: OKRCycle; objectives: Objective[]; keyResults: KeyResult[] }): GoalsCopy {
  const cycles = storedCycles(d);
  const objectives0 = storedObjectives(d);
  const refs = objectiveRefs(d);
  const existing = pickMonthCycle(cycles, built.cycle.month, built.cycle.year, refs);
  const hasGoals = existing ? refs.some(o => o.cycleId === existing.id) : false;
  if (hasGoals) return { status: 'refused', reason: 'has-goals', cycle: existing };
  if (built.objectives.length === 0) return { status: 'refused', reason: 'nothing-to-copy', cycle: existing };

  const cycle = existing ?? built.cycle;
  const keyResults0 = storedKeyResults(d);
  if (!existing) listOf(d, 'cycles').push(sanitizeForAutomerge(built.cycle));
  const pushedObjectives = built.objectives.map(o => ({ ...o, cycleId: cycle.id }));
  const objectivesList = listOf(d, 'objectives');
  for (const o of pushedObjectives) objectivesList.push(sanitizeForAutomerge(o));
  const keyResultsList = listOf(d, 'keyResults');
  for (const kr of built.keyResults) keyResultsList.push(sanitizeForAutomerge(kr));
  return {
    status: 'copied', cycle, cycleCreated: !existing, copied: built.objectives.length,
    cycles: existing ? cycles : [...cycles, built.cycle],
    objectives: [...objectives0, ...pushedObjectives],
    keyResults: [...keyResults0, ...built.keyResults],
  };
}

/** Add a cycle cloned by `cloneCycleStructure` (its ids are already in the caller's state) to the doc. */
export async function appendClonedCycle(built: { cycle: OKRCycle; objectives: Objective[]; keyResults: KeyResult[] }): Promise<GoalsCopy> {
  const out: { value: GoalsCopy } = { value: { status: 'refused', reason: 'nothing-to-copy', cycle: null } };
  await updateAutomergeDoc('Clone cycle', (d) => {
    out.value = writeClonedGoals(d, built);
  });
  return out.value;
}

/**
 * Copy a cycle's goals into a month's cycle, from the doc as it is now: the
 * month's cycle is reused when it exists and is empty, created when missing, and
 * refused when it already has goals.
 */
export async function copyGoalsToMonth(
  sourceCycleId: string,
  month: number,
  year: number,
  now: string = new Date().toISOString(),
): Promise<GoalsCopy> {
  const out: { value: GoalsCopy } = { value: { status: 'source-missing' } };
  await updateAutomergeDoc('Copy goals to a month', (d) => {
    const source = storedCycles(d).find(c => c.id === sourceCycleId);
    if (!source) return;
    const cycle = newMonthCycle(month, year, now);
    const { objectives, keyResults } = cloneGoals(
      storedObjectives(d).filter(o => o.cycleId === source.id),
      storedKeyResults(d),
      cycle.id,
      now,
    );
    out.value = writeClonedGoals(d, { cycle, objectives, keyResults });
  });
  return out.value;
}

/**
 * How many goals the month's cycle holds in the live doc right now (0 when it has no cycle).
 * After a write fails this says whether the change still reached the doc, which is saved with the next write.
 */
export async function countMonthGoals(month: number, year: number): Promise<number> {
  const [cycles, objectives] = await Promise.all([loadCycles(), loadObjectives()]);
  const cycle = pickMonthCycle(cycles, month, year, objectives);
  return cycle ? objectives.filter(o => o.cycleId === cycle.id).length : 0;
}

// ===== REVIEWS =====

export async function loadReviews(): Promise<WeeklyReview[]> {
  try {
    const doc = await getAutomergeDoc();
    const revs = Array.isArray(doc.reviews) ? doc.reviews.map(normalizeReview).filter((r): r is WeeklyReview => r !== null) : [];
    return JSON.parse(JSON.stringify(revs));
  } catch {
    return [];
  }
}

export async function saveReviews(reviews: WeeklyReview[]): Promise<void> {
  await updateAutomergeDoc('Update reviews', (d) => {
    d.reviews = sanitizeForAutomerge(reviews);
  });
}

// Autosave path: writes the draft at its index in d.reviews (persistence rule
// 11 — never overwrite the array from component state). Refuses to touch a
// week that already has a review; edits to finished reviews go through the
// explicit save paths instead.
export async function saveReviewDraft(draft: WeeklyReview): Promise<void> {
  await updateAutomergeDoc('Save review draft', (d) => {
    const reviews = Array.isArray(d.reviews) ? d.reviews : [];
    const idx = reviews.findIndex(r => r && r.weekStartDate === draft.weekStartDate);
    if (idx >= 0) {
      if (reviews[idx].completedAt) return;
      reviews[idx] = sanitizeForAutomerge(draft);
    } else {
      reviews.push(sanitizeForAutomerge(draft));
    }
  });
}

// Finish path: replaces whatever exists for the week (draft or completed)
// with the completed review — dedupe by week, never duplicate.
export async function saveCompletedReview(review: WeeklyReview): Promise<void> {
  await updateAutomergeDoc('Save completed review', (d) => {
    const reviews = Array.isArray(d.reviews) ? d.reviews : [];
    const idx = reviews.findIndex(r => r && r.weekStartDate === review.weekStartDate);
    const clean = sanitizeForAutomerge({ ...review, completedAt: review.completedAt ?? new Date().toISOString() });
    if (idx >= 0) reviews[idx] = clean;
    else reviews.push(clean);
  });
}

// Reopen path (round 3): a completed review returns to a draft — the
// completion stamp clears in place (persistence rule 11, never an array
// overwrite from component state). Answers and prompts stay; Finish
// re-stamps via saveCompletedReview.
export async function reopenReview(weekStart: string): Promise<void> {
  await updateAutomergeDoc('Reopen review', (d) => {
    const reviews = Array.isArray(d.reviews) ? d.reviews : [];
    const idx = reviews.findIndex(r => r && r.weekStartDate === weekStart);
    if (idx >= 0 && reviews[idx].completedAt) delete reviews[idx].completedAt;
  });
}

// ===== WALKTHROUGH =====

export type WalkthroughState = 'not_seen' | 'seen' | 'dismissed';

export async function loadWalkthroughState(): Promise<WalkthroughState> {
  try {
    const doc = await getAutomergeDoc();
    return doc.walkthroughState || 'not_seen';
  } catch {
    return 'not_seen';
  }
}

export async function saveWalkthroughState(state: WalkthroughState): Promise<void> {
  await updateAutomergeDoc('Update walkthroughState', (d) => {
    d.walkthroughState = state;
  });
}

/**
 * The tour shows by itself on a first launch only. 'seen' and 'dismissed' both
 * mean it was shown once; they used to differ (a seen tour came back at random,
 * a surprise popup), and the state keeps both values so old docs and mobile
 * stay valid. Help & tour opens it on demand.
 */
export function shouldShowWalkthrough(state: WalkthroughState): boolean {
  return state === 'not_seen';
}
