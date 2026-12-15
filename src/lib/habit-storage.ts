import { getAutomergeDoc, updateAutomergeDoc, sanitizeForAutomerge } from './automerge-storage';
import type { Habit, HabitStatus } from './domain-types';
import { normalizeHabit as normalizeHabitCore } from './normalizers';
import { parseDateKey, addDays, getMondayOf } from './date-utils';
import {
  newHabit,
  computeHabitStreaks,
  buildHabitWeekMatrix,
  buildHabitAnalytics,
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
export async function addHabit(habit: Habit): Promise<Habit[]> {
  let updated: Habit[] = [];
  await updateAutomergeDoc('Add habit', (d) => {
    if (!Array.isArray(d.habits)) d.habits = [];
    if (!d.habits.some((h) => h && h.id === habit.id)) {
      d.habits.push(sanitizeForAutomerge(habit));
    }
    updated = storedHabits(d.habits);
  });
  return updated;
}

/**
 * Set or clear one day's tick, idempotently.
 */
export async function setHabitTick(habitId: string, dateISO: string, ticked: boolean): Promise<Habit[]> {
  let updated: Habit[] = [];
  await updateAutomergeDoc(ticked ? 'Tick habit' : 'Untick habit', (d) => {
    if (!Array.isArray(d.habits)) return;
    const habit = d.habits.find((h) => h && h.id === habitId);
    if (habit) {
      if (!Array.isArray(habit.ticks)) habit.ticks = [];
      const ticks = habit.ticks;
      let changed = false;
      if (ticked) {
        if (!ticks.includes(dateISO)) {
          let at = ticks.length;
          while (at > 0 && ticks[at - 1] > dateISO) at--;
          ticks.splice(at, 0, dateISO);
          changed = true;
        }
      } else {
        for (let i = ticks.length - 1; i >= 0; i--) {
          if (ticks[i] === dateISO) {
            ticks.splice(i, 1);
            changed = true;
          }
        }
      }
      if (changed) habit.updatedAt = new Date().toISOString();
    }
    updated = storedHabits(d.habits);
  });
  return updated;
}

/** Change one habit's status in place. A missing habit is a no-op. */
export async function setHabitStatus(habitId: string, status: HabitStatus): Promise<Habit[]> {
  let updated: Habit[] = [];
  await updateAutomergeDoc('Update habit status', (d) => {
    if (!Array.isArray(d.habits)) return;
    const habit = d.habits.find((h) => h && h.id === habitId);
    if (habit && habit.status !== status) {
      habit.status = status;
      habit.updatedAt = new Date().toISOString();
    }
    updated = storedHabits(d.habits);
  });
  return updated;
}
