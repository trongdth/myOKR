/**
 * RFC 0004: the pure rules behind First-Win setup, the cold-start prompt and the
 * first-move line on Day plan. Everything is derived from plain data the caller
 * passes in; there are no storage imports, so pure-Node tests can pin every rule
 * with fixed dates. The device-local state (`myokr_first_win_state`) is read and
 * written by prompt-store.ts.
 *
 * Only key results the app tracks by itself count: focus and completed-task key
 * results, and habit key results whose habit exists. A manual key result moves
 * only when the user updates it at a review, so a prompt about it would be wrong.
 */
import {
  addDaysStr,
  diffDays,
  isDateKey,
  krValueAsOf,
  toLocalDateKey,
  type CyclePaceSnapshot,
  type KrPaceSummary,
  type PaceCompletionMode,
  type PaceDataContext,
  type PaceHabit,
} from './pace';
import { isSnoozed, type SnoozeState } from './drift-nudge';
import {
  actedOnToday,
  rescueFor,
  rolledOverTaskGroups,
  type KrRescue,
  type RescueCycle,
  type RescueInput,
  type RescueKeyResult,
} from './kr-rescue';
import { pickMonthCycle, type MonthCycle } from './month-cycle';
import { COLD_START_PROMPT, type SlotPromptId } from './prompt-slot';

export type FirstWinHabit = PaceHabit & { name: string };

// ===== State (device-local `myokr_first_win_state`) =====

export interface ColdStartRecord {
  /** The cycle month, 'YYYY-MM'. */
  month: string;
  /** The local days the prompt showed this month (at most COLD_START_MAX_SHOWN_DAYS count). */
  shownOn: string[];
  /** "Not this cycle": no more this month. */
  dismissed: boolean;
}

export interface FirstMoveRecord {
  month: string;
  krId: string;
  /** The value when it moved. */
  value: number;
  /** The local day it moved; the line shows that day only. */
  date: string;
  /** Hidden by the user, or consumed silently (progress that predates the sighting). */
  hidden: boolean;
}

export interface FirstWinState {
  v: 1;
  /** First-Win setup was started or skipped on this device: it does not open by itself again. */
  setupDone: boolean;
  /** The local day setup was finished or skipped: the cold-start prompt stays quiet that day. */
  handledOn: string | null;
  coldStart: ColdStartRecord | null;
  /** The first day this device saw the month's cycle with every tracked key result at zero. */
  zeroSeen: { month: string; date: string } | null;
  firstMove: FirstMoveRecord | null;
}

export const EMPTY_FIRST_WIN: FirstWinState = {
  v: 1, setupDone: false, handledOn: null, coldStart: null, zeroSeen: null, firstMove: null,
};

const MONTH_KEY_RE = /^\d{4}-\d{2}$/;
const isMonthKey = (v: unknown): v is string => typeof v === 'string' && MONTH_KEY_RE.test(v);
const asRecord = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

/** A cycle's month as 'YYYY-MM': the key every per-cycle field of the state uses. */
export function monthKeyOf(cycle: { month: number; year: number }): string {
  return `${cycle.year}-${String(cycle.month + 1).padStart(2, '0')}`;
}

function parseColdStart(v: unknown): ColdStartRecord | null {
  const r = asRecord(v);
  if (!r || !isMonthKey(r.month) || !Array.isArray(r.shownOn) || typeof r.dismissed !== 'boolean') return null;
  return { month: r.month, shownOn: r.shownOn.filter(isDateKey), dismissed: r.dismissed };
}

function parseFirstMove(v: unknown): FirstMoveRecord | null {
  const r = asRecord(v);
  if (!r || !isMonthKey(r.month) || typeof r.krId !== 'string' || !isDateKey(r.date)) return null;
  const value = typeof r.value === 'number' && Number.isFinite(r.value) ? r.value : 0;
  return { month: r.month, krId: r.krId, value, date: r.date, hidden: r.hidden === true };
}

/** Tolerant read, field by field: a bad field reads as empty without taking the others with it. */
export function parseFirstWinState(raw: string | null): FirstWinState {
  if (!raw) return EMPTY_FIRST_WIN;
  try {
    const p = asRecord(JSON.parse(raw));
    if (!p || p.v !== 1) return EMPTY_FIRST_WIN;
    const zero = asRecord(p.zeroSeen);
    return {
      v: 1,
      setupDone: p.setupDone === true,
      handledOn: isDateKey(p.handledOn) ? p.handledOn : null,
      coldStart: parseColdStart(p.coldStart),
      zeroSeen: zero && isMonthKey(zero.month) && isDateKey(zero.date) ? { month: zero.month, date: zero.date } : null,
      firstMove: parseFirstMove(p.firstMove),
    };
  } catch {
    return EMPTY_FIRST_WIN;
  }
}

// ===== Which key results count =====

/** Key results a task moves: a focus session or a finished task. */
const TASK_MODES: readonly PaceCompletionMode[] = ['focus_pomodoros', 'focus_hours', 'completed_tasks'];

/** Tracked by the app itself: a task moves it, or a tick of its habit. A habit key result needs its habit. */
export function isAutoTracked(
  kr: { completionMode: PaceCompletionMode; habitId?: string },
  habits: readonly { id: string }[],
): boolean {
  if (kr.completionMode === 'habit') return !!kr.habitId && habits.some((h) => h.id === kr.habitId);
  return TASK_MODES.includes(kr.completionMode);
}

interface Tracked {
  kr: RescueKeyResult;
  summary: KrPaceSummary;
}

/** The tracked key results of the cycle's snapshot, in panel order (objective order, then list order). */
function trackedInPanelOrder(snapshot: CyclePaceSnapshot, keyResults: readonly RescueKeyResult[], habits: readonly { id: string }[]): Tracked[] {
  const byId = new Map(keyResults.map((k) => [k.id, k]));
  const out: Tracked[] = [];
  for (const objective of snapshot.objectives) {
    for (const summary of objective.krs) {
      const kr = byId.get(summary.id);
      if (kr && isAutoTracked(kr, habits)) out.push({ kr, summary });
    }
  }
  return out;
}

// ===== The cold-start prompt =====

/** The window runs this many days from its start: days 1 to 7. */
export const COLD_START_DAYS = 7;
/** It shows on at most this many days per cycle, counting only the days it was shown. */
export const COLD_START_MAX_SHOWN_DAYS = 3;

/** 'YYYY-MM-01' of the cycle's calendar month. */
function firstOfCycleMonth(cycle: { month: number; year: number }): string {
  return `${monthKeyOf(cycle)}-01`;
}

/**
 * Day 1 of the window: the later of the 1st of the cycle month and the earliest
 * local creation date among the tracked key results. A user who installs on the
 * 20th gets their own seven days, and the drift nudge (which needs a key result
 * a week old and a week into the month) takes over right after. Null when
 * nothing is tracked.
 */
export function coldStartAnchor(cycle: { month: number; year: number }, tracked: readonly { createdAt: string }[]): string | null {
  if (tracked.length === 0) return null;
  const created = tracked.map((k) => toLocalDateKey(k.createdAt)).filter(Boolean).sort();
  const first = firstOfCycleMonth(cycle);
  return created.length > 0 && created[0] > first ? created[0] : first;
}

export interface ColdStartInput extends RescueInput {
  /** The cycle that holds today's week (month-cycle.ts), or null. */
  cycle: RescueCycle | null;
  snapshot: CyclePaceSnapshot;
  habits: FirstWinHabit[];
  state: FirstWinState;
  /** Today's Pomodoro budget is used up: only habit key results are offered. */
  budgetUsedUp: boolean;
  /** First-Win setup is on screen: one ask at a time. */
  setupOpen: boolean;
  /** The key result the slot pinned earlier today, if any. */
  pinnedKrId?: string | null;
}

export interface ColdStartNudge {
  /** The local date this was computed for; handlers re-check it. */
  dateISO: string;
  cycleId: string;
  month: string;
  krId: string;
  krTitle: string;
  objectiveId: string;
  mode: PaceCompletionMode;
  /** The habit's name for a habit key result. */
  habitName: string | null;
  rescue: KrRescue;
}

/**
 * The one tracked key result to prompt about today, with its rescue, or null.
 * It applies while every tracked key result of the cycle is still at zero, in
 * the seven days from the window's start, until the user dismisses it or has
 * seen it on three days.
 */
export function selectColdStart(input: ColdStartInput): ColdStartNudge | null {
  const { todayISO, cycle, snapshot, state } = input;
  if (!cycle || !snapshot.span || snapshot.closed) return null;
  if (input.setupOpen || state.handledOn === todayISO) return null;

  const month = monthKeyOf(cycle);
  const record = state.coldStart && state.coldStart.month === month ? state.coldStart : null;
  if (record?.dismissed) return null;
  // The day it is already pinned on still shows, so a third day does not vanish when it is recorded.
  if (record && record.shownOn.length >= COLD_START_MAX_SHOWN_DAYS && !record.shownOn.includes(todayISO)) return null;

  const tracked = trackedInPanelOrder(snapshot, input.keyResults, input.habits);
  if (tracked.length === 0 || tracked.some((t) => t.summary.value > 0)) return null;

  const anchor = coldStartAnchor(cycle, tracked.map((t) => t.kr));
  if (!anchor) return null;
  const day = diffDays(anchor, todayISO);
  if (day < 0 || day >= COLD_START_DAYS) return null;

  for (const { kr, summary } of tracked) {
    // The slot pins its key result for the day: when it stops qualifying, nothing else takes its place.
    if (input.pinnedKrId && kr.id !== input.pinnedKrId) continue;
    const habit = kr.completionMode === 'habit' ? input.habits.find((h) => h.id === kr.habitId) : undefined;
    if (!habit && input.budgetUsedUp) continue;

    const linkedIds = new Set(input.tasks.filter((t) => t.keyResultId === kr.id).map((t) => t.id));
    const rolledGroups = rolledOverTaskGroups(input, cycle, kr);
    if (actedOnToday(input, linkedIds, rolledGroups.flat())) continue;

    return {
      dateISO: todayISO,
      cycleId: cycle.id,
      month,
      krId: kr.id,
      krTitle: kr.title,
      objectiveId: summary.objectiveId,
      mode: kr.completionMode,
      habitName: habit?.name ?? null,
      rescue: habit ? { kind: 'show_habit', habitId: habit.id, habitName: habit.name } : rescueFor(input, kr, rolledGroups),
    };
  }
  return null;
}

/** The mode-specific line after "No progress yet this cycle.". */
export function coldStartHint(mode: PaceCompletionMode, habitName: string | null): string {
  if (mode === 'habit') return `One tick of ${habitName ?? 'the habit'} gets it moving.`;
  if (mode === 'completed_tasks') return 'Finishing one task gets it moving.';
  return 'One focus session gets it moving.';
}

/** Record that the prompt showed today (once per day); a new month starts a fresh record. */
export function recordColdStartShown(state: FirstWinState, month: string, todayISO: string): FirstWinState {
  const record = state.coldStart && state.coldStart.month === month ? state.coldStart : { month, shownOn: [], dismissed: false };
  if (state.coldStart === record && record.shownOn.includes(todayISO)) return state;
  if (record.shownOn.includes(todayISO)) return { ...state, coldStart: record };
  return { ...state, coldStart: { ...record, shownOn: [...record.shownOn, todayISO] } };
}

/** "Not this cycle": no more this month. The days already shown are kept. */
export function dismissColdStart(state: FirstWinState, month: string): FirstWinState {
  const record = state.coldStart && state.coldStart.month === month ? state.coldStart : { month, shownOn: [], dismissed: false };
  return { ...state, coldStart: { ...record, dismissed: true } };
}

// ===== The empty plan, and First-Win setup =====

/**
 * A habit tick counts only inside its cycle's calendar month (pace.ts), while Day plan's "this month"
 * can already be next month in the last days of one. The first day a tick counts for the cycle, or
 * null when today already counts: First-Win must not tell a user on 29 December to tick for January.
 */
export function habitTicksCountFrom(todayISO: string, cycle: { month: number; year: number }): string | null {
  const first = `${monthKeyOf(cycle)}-01`;
  return todayISO < first ? first : null;
}

/**
 * D25: a cold-start rescue promises a session that moves the key result, so its
 * task becomes the NOW task (right after NOW while a session runs or is paused).
 * The drift nudge keeps RFC 0002's rule: its task goes to the end of Up next.
 */
export function rescueTaskGoesFirst(promptId: SlotPromptId): boolean {
  return promptId === COLD_START_PROMPT;
}

/** Whether a prompt's rescue puts a task in the plan (so the empty plan's own starter form must step aside). */
export function offersTaskRescue(rescue: KrRescue | null): boolean {
  return !!rescue && rescue.kind !== 'show_habit';
}

/**
 * Whether the empty plan's starter form shows. It needs a key result a task can move, and it steps aside
 * while a prompt offers its own task rescue (the plan never shows two starter buttons), but never while it
 * already holds text or has focus: that would swallow what the user is typing.
 */
export function showStarterForm(input: { hasTarget: boolean; stepAside: boolean; hasText: boolean; focused: boolean }): boolean {
  return input.hasTarget && (!input.stepAside || input.hasText || input.focused);
}

export interface StarterTargetInput extends RescueInput {
  cycle: RescueCycle | null;
  snapshot: CyclePaceSnapshot;
  habits: FirstWinHabit[];
  /** The drift nudge's per-key-result "Not today" ladder. */
  snoozes: SnoozeState;
}

/**
 * The key result the empty plan's starter form adds a task for: the first one in
 * panel order that a task can move, skipping one the user snoozed today or has
 * finished, and preferring one not acted on today. When every one was acted on today
 * (the first task of a new install, just finished) it is the first of them: the form
 * is the user's own way to keep going, not a prompt about a key result they already
 * moved, and an empty plan must not be a dead end. Null when there is none.
 */
export function starterTargetKr(input: StarterTargetInput): { krId: string; krTitle: string; objectiveId: string } | null {
  const { cycle, todayISO } = input;
  if (!cycle) return null;
  let actedOn: { krId: string; krTitle: string; objectiveId: string } | null = null;
  for (const { kr, summary } of trackedInPanelOrder(input.snapshot, input.keyResults, input.habits)) {
    if (!TASK_MODES.includes(kr.completionMode)) continue;
    if (isSnoozed(input.snoozes, cycle.id, kr.id, todayISO)) continue;
    if (summary.target > 0 && summary.value >= summary.target) continue;
    const candidate = { krId: kr.id, krTitle: kr.title, objectiveId: summary.objectiveId };
    const linkedIds = new Set(input.tasks.filter((t) => t.keyResultId === kr.id).map((t) => t.id));
    if (actedOnToday(input, linkedIds, rolledOverTaskGroups(input, cycle, kr).flat())) {
      actedOn ??= candidate;
      continue;
    }
    return candidate;
  }
  return actedOn;
}

/** First-Win setup opens by itself only for a user with no objectives and no tasks at all, who has not skipped it. */
export function shouldAutoOpenSetup(input: { objectives: number; tasks: number; state: FirstWinState }): boolean {
  return input.objectives === 0 && input.tasks === 0 && !input.state.setupDone;
}

/** Setup was finished or skipped: it does not open again by itself, and the cold-start prompt is quiet today. */
export function finishSetup(state: FirstWinState, todayISO: string): FirstWinState {
  return { ...state, setupDone: true, handledOn: todayISO };
}

/**
 * Where "Copy last month's goals" takes goals from: the most recent cycle before
 * the target month that has goals (an empty month in between is skipped). Of
 * twin months the one with goals. Null when there is none.
 */
export function copySourceCycle<C extends MonthCycle>(
  cycles: readonly C[],
  objectives: readonly { cycleId: string }[],
  month: number,
  year: number,
): C | null {
  const target = year * 12 + month;
  const withGoals = new Set(objectives.map((o) => o.cycleId));
  const months = [...new Set(cycles.map((c) => c.year * 12 + c.month).filter((m) => m < target))].sort((a, b) => b - a);
  for (const m of months) {
    const picked = pickMonthCycle(cycles, m % 12, Math.floor(m / 12), objectives);
    if (picked && withGoals.has(picked.id)) return picked;
  }
  return null;
}

// ===== The first-move line =====

export interface FirstMoveInput {
  todayISO: string;
  cycle: RescueCycle | null;
  snapshot: CyclePaceSnapshot;
  keyResults: RescueKeyResult[];
  habits: FirstWinHabit[];
  ctx: PaceDataContext;
  state: FirstWinState;
}

export interface FirstMoveLine {
  krId: string;
  krTitle: string;
  value: number;
  target: number;
  unit: string;
}

/**
 * One calm line, once per cycle, the day the first tracked key result leaves
 * zero. It is detected from the data, not from an event, and only for a cycle
 * this device saw at zero first, so a user who already had progress never gets
 * it. Returns the state to keep (the same object when nothing changed) and the
 * line to show today. The caller calls it while the window is visible.
 */
export function stepFirstMove(input: FirstMoveInput): { state: FirstWinState; line: FirstMoveLine | null } {
  const { todayISO, cycle, snapshot } = input;
  let state = input.state;
  if (!cycle || !snapshot.span || snapshot.closed) return { state, line: null };

  const tracked = trackedInPanelOrder(snapshot, input.keyResults, input.habits);
  if (tracked.length === 0) return { state, line: null };

  const month = monthKeyOf(cycle);
  const allZero = tracked.every((t) => t.summary.value === 0);
  const valueOf = (krId: string) => tracked.find((t) => t.kr.id === krId)?.summary.value ?? 0;

  if (allZero && state.zeroSeen?.month !== month) {
    state = { ...state, zeroSeen: { month, date: todayISO } };
  }

  // A line whose key result fell back to zero the same day is taken back.
  const moved = state.firstMove;
  if (moved && moved.month === month && moved.date === todayISO && !moved.hidden && valueOf(moved.krId) === 0) {
    state = { ...state, firstMove: null };
  }

  if (!allZero && state.zeroSeen?.month === month && state.firstMove?.month !== month) {
    const first = tracked.find((t) => t.summary.value > 0)!;
    // Progress that existed before today is not today's first move: a stale doc that later merged it, or days of
    // sessions while this screen was not open (the app can start on Session). It is consumed without a line, so a
    // late "First progress this cycle" never claims a day it did not happen on.
    const yesterday = addDaysStr(todayISO, -1);
    const movedBeforeToday = tracked.some((t) => krValueAsOf(t.kr, cycle, input.ctx, yesterday, 0) > 0);
    state = {
      ...state,
      firstMove: { month, krId: first.kr.id, value: first.summary.value, date: todayISO, hidden: movedBeforeToday },
    };
  }

  const record = state.firstMove;
  if (!record || record.month !== month || record.date !== todayISO || record.hidden) return { state, line: null };
  const current = tracked.find((t) => t.kr.id === record.krId);
  if (!current || current.summary.value <= 0) return { state, line: null };
  return {
    state,
    line: {
      krId: current.kr.id,
      krTitle: current.kr.title,
      value: current.summary.value,
      target: current.summary.target,
      unit: current.kr.unit ?? '',
    },
  };
}

/** "Hide" on the line: it stays hidden for the rest of the day. */
export function hideFirstMove(state: FirstWinState): FirstWinState {
  return state.firstMove ? { ...state, firstMove: { ...state.firstMove, hidden: true } } : state;
}

/** `First progress this cycle: Write essays, 1 of 20 pomodoros.` */
export function formatFirstMove(line: FirstMoveLine): string {
  const num = (n: number) => String(Number(n.toFixed(2)));
  const unit = line.unit ? ` ${line.unit}` : '';
  return `First progress this cycle: ${line.krTitle}, ${num(line.value)} of ${num(line.target)}${unit}.`;
}
