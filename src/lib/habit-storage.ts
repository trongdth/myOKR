import {
  getAutomergeDoc,
  plainId,
  plainStr,
  sanitizeForAutomerge,
  updateAutomergeDoc,
  updateAutomergeDocWithDeadline,
} from './automerge-storage';
import { COMPLETION_MODE_META, type Habit, type HabitStatus } from './domain-types';
import {
  normalizeCycle as normalizeCycleCore,
  normalizeHabit as normalizeHabitCore,
  normalizeKeyResult as normalizeKeyResultCore,
  normalizeObjective as normalizeObjectiveCore,
  normalizeSettings as normalizeSettingsCore,
  normalizeTask as normalizeTaskCore,
} from './normalizers';
import { assertIdIsFree } from './mcp-write-validation';
import { parseDateKey, addDays, getLocalDateString, getMondayOf } from './date-utils';
import {
  newHabit,
  computeHabitStreaks,
  buildHabitWeekMatrix,
  buildHabitAnalytics,
  getEffectiveCurrentValue,
  type HabitCellState,
  type HabitWeekDay,
  type HabitMatrixCell,
  type HabitMatrixRow,
  type HabitWeekMatrix,
  type HabitAnalyticsPerHabit,
  type HabitAnalyticsWeakDay,
  type HabitAnalytics,
} from './okr-pure';

export {
  newHabit,
  parseDateKey,
  addDays,
  computeHabitStreaks,
  getMondayOf,
  buildHabitWeekMatrix,
  buildHabitAnalytics,
  type HabitStatus,
  type Habit,
  type HabitCellState,
  type HabitWeekDay,
  type HabitMatrixCell,
  type HabitMatrixRow,
  type HabitWeekMatrix,
  type HabitAnalyticsPerHabit,
  type HabitAnalyticsWeakDay,
  type HabitAnalytics,
};

export function normalizeHabit(h: unknown, index = 0): Habit | null {
  return normalizeHabitCore(h, {
    index,
    fallbackId: (_, i) => `missing-habit-${i}`,
    nowIso: new Date().toISOString(),
  });
}

export async function loadHabits(): Promise<Habit[]> {
  try {
    const doc = await getAutomergeDoc();
    const habits = Array.isArray(doc.habits)
      ? doc.habits.map((h, i) => normalizeHabit(h, i)).filter((h): h is Habit => h !== null)
      : [];
    return JSON.parse(JSON.stringify(habits));
  } catch {
    return [];
  }
}

export async function saveHabits(habits: Habit[]): Promise<void> {
  await updateAutomergeDoc('Update habits', (d) => {
    d.habits = sanitizeForAutomerge(habits);
  });
}

// ===== In-place habit writes (persistence rule 11) =====

function storedHabits(list: unknown): Habit[] {
  return Array.isArray(list) ? list.map((h, i) => normalizeHabit(h, i)).filter((h): h is Habit => h !== null) : [];
}

/** Append a habit in place. The list is created only when absent; an id that is already stored is not added twice. */
export async function addHabit(
  habit: Habit,
  opts: { refuseUsedId?: boolean; deadlineEpochMs?: number } = {},
): Promise<Habit[]> {
  let updated: Habit[] = [];
  await updateAutomergeDocWithDeadline('Add habit', (d) => {
    if (!Array.isArray(d.habits)) d.habits = [];
    if (opts.refuseUsedId) assertIdIsFree(d.habits, habit.id, plainId, 'Habit');
    if (!d.habits.some((h) => plainId(h) === habit.id)) {
      d.habits.push(sanitizeForAutomerge(habit));
    }
    updated = storedHabits(d.habits);
  }, opts.deadlineEpochMs);
  return updated;
}

/**
 * Set or clear one day's tick, idempotently.
 */
export async function setHabitTick(
  habitId: string,
  dateISO: string,
  ticked: boolean,
  opts: { deadlineEpochMs?: number; nowIso?: string } = {},
): Promise<Habit[]> {
  let updated: Habit[] = [];
  await updateAutomergeDocWithDeadline(ticked ? 'Tick habit' : 'Untick habit', (d) => {
    if (!Array.isArray(d.habits)) return;
    const habit = d.habits.find((h) => plainId(h) === habitId);
    if (habit) {
      if (!Array.isArray(habit.ticks)) habit.ticks = [];
      const ticks = habit.ticks;
      let changed = false;
      if (ticked) {
        if (!ticks.some((t) => plainStr(t) === dateISO)) {
          let at = ticks.length;
          while (at > 0 && plainStr(ticks[at - 1]) > dateISO) at--;
          ticks.splice(at, 0, dateISO);
          changed = true;
        }
      } else {
        for (let i = ticks.length - 1; i >= 0; i--) {
          if (plainStr(ticks[i]) === dateISO) {
            ticks.splice(i, 1);
            changed = true;
          }
        }
      }
      if (changed) habit.updatedAt = opts.nowIso ?? new Date().toISOString();
    }
    updated = storedHabits(d.habits);
  }, opts.deadlineEpochMs);
  return updated;
}

/** Change one habit's status in place. A missing habit is a no-op. */
export async function setHabitStatus(
  habitId: string,
  status: HabitStatus,
  opts: { deadlineEpochMs?: number; nowIso?: string } = {},
): Promise<Habit[]> {
  let updated: Habit[] = [];
  await updateAutomergeDocWithDeadline('Update habit status', (d) => {
    if (!Array.isArray(d.habits)) return;
    const habit = d.habits.find((h) => plainId(h) === habitId);
    if (habit && plainStr(habit.status) !== status) {
      habit.status = status;
      habit.updatedAt = opts.nowIso ?? new Date().toISOString();
    }
    updated = storedHabits(d.habits);
  }, opts.deadlineEpochMs);
  return updated;
}

/** Update a single habit's name and/or status in place. Returns null if not found. */
export async function updateHabitInPlace(
  habitId: string,
  patch: { name?: string; status?: HabitStatus },
  opts: { nowIso?: string; deadlineEpochMs?: number } = {},
): Promise<Habit | null> {
  let result: Habit | null = null;
  await updateAutomergeDocWithDeadline('Update habit', (d) => {
    if (!Array.isArray(d.habits)) return;
    const idx = d.habits.findIndex((h) => plainId(h) === habitId);
    if (idx === -1) return;
    const raw = d.habits[idx] as unknown as Record<string, unknown>;
    let changed = false;
    if (patch.name !== undefined && plainStr(raw.name) !== patch.name) {
      raw.name = patch.name;
      changed = true;
    }
    if (patch.status !== undefined && plainStr(raw.status) !== patch.status) {
      raw.status = patch.status;
      changed = true;
    }
    if (changed) {
      raw.updatedAt = opts.nowIso ?? new Date().toISOString();
    }
    const normalized = normalizeHabit(raw, idx);
    result = normalized ? JSON.parse(JSON.stringify(normalized)) : null;
  }, opts.deadlineEpochMs);
  return result;
}

/**
 * Delete one habit in place and atomically convert any linked `habit`-mode KRs
 * back to `manual`, preserving their current cycle tick count inside the same
 * Automerge transaction (never reading stale React state).
 */
export async function deleteHabitInPlace(
  habitId: string,
  opts: { todayISO?: string; nowIso?: string; deadlineEpochMs?: number } = {},
): Promise<{ deleted: boolean; convertedKrIds: string[] }> {
  let outcome: { deleted: boolean; convertedKrIds: string[] } = { deleted: false, convertedKrIds: [] };
  await updateAutomergeDocWithDeadline('Delete habit', (d) => {
    if (!Array.isArray(d.habits)) return;
    const idx = d.habits.findIndex((h) => plainId(h) === habitId);
    if (idx === -1) return;

    const nowIso = opts.nowIso ?? new Date().toISOString();
    const todayISO = opts.todayISO ?? getLocalDateString();
    const habits = storedHabits(d.habits);
    const tasks = Array.isArray(d.tasks)
      ? d.tasks.map((t, i) => normalizeTaskCore(t, { index: i })).filter((t): t is NonNullable<typeof t> => t !== null)
      : [];
    const objectives = Array.isArray(d.objectives)
      ? d.objectives.map((o, i) => normalizeObjectiveCore(o, { index: i })).filter((o): o is NonNullable<typeof o> => o !== null)
      : [];
    const cycles = Array.isArray(d.cycles)
      ? d.cycles.map((c, i) => normalizeCycleCore(c, { index: i })).filter((c): c is NonNullable<typeof c> => c !== null)
      : [];
    const settings = normalizeSettingsCore(d.settings);

    const convertedKrIds: string[] = [];
    if (Array.isArray(d.keyResults)) {
      for (let i = 0; i < d.keyResults.length; i++) {
        const rawKr = d.keyResults[i] as unknown as Record<string, unknown> | null;
        if (!rawKr || plainStr(rawKr.habitId) !== habitId) continue;
        const normKr = normalizeKeyResultCore(rawKr, { index: i });
        const preserved = normKr
          ? getEffectiveCurrentValue(normKr, tasks, settings.focusDuration, habits, objectives, cycles, todayISO)
          : 0;
        rawKr.completionMode = 'manual';
        rawKr.unit = COMPLETION_MODE_META.manual.unit;
        rawKr.currentValue = preserved;
        rawKr.updatedAt = nowIso;
        delete rawKr.habitId;
        const krId = plainId(rawKr);
        if (krId) convertedKrIds.push(krId);
      }
    }

    d.habits.splice(idx, 1);
    outcome = { deleted: true, convertedKrIds };
  }, opts.deadlineEpochMs);
  return outcome;
}
