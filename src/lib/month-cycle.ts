/**
 * Which cycle is "this month" (RFC 0004). Pure: no storage imports, so pure-Node
 * tests and the other pure modules (first-win.ts) can use it.
 *
 * A cycle is one calendar month, but two devices can each create the cycle for a
 * month before they sync, so a month can hold twins. `pickMonthCycle` is the one
 * rule that picks among them, wherever a cycle is looked up by month.
 */
import { getExclusiveCycleForDate } from './cycle-windows';

export interface MonthCycle {
  id: string;
  /** 0-11. */
  month: number;
  year: number;
  createdAt?: string;
}

/**
 * The cycle of a month. Among twins: the one that has goals, then the oldest,
 * then the lowest id, so every device and every screen picks the same one. Null
 * when no cycle has that month.
 */
export function pickMonthCycle<C extends MonthCycle>(
  cycles: readonly C[],
  month: number,
  year: number,
  objectives: readonly { cycleId: string }[] = [],
): C | null {
  const withGoals = new Set(objectives.map((o) => o.cycleId));
  let best: C | null = null;
  for (const c of cycles) {
    if (c.month !== month || c.year !== year) continue;
    if (!best || beats(c, best, withGoals)) best = c;
  }
  return best;
}

function beats(a: MonthCycle, b: MonthCycle, withGoals: Set<string>): boolean {
  const goalsA = withGoals.has(a.id);
  const goalsB = withGoals.has(b.id);
  if (goalsA !== goalsB) return goalsA;
  const createdA = a.createdAt ?? '';
  const createdB = b.createdAt ?? '';
  if (createdA !== createdB) return createdA < createdB;
  return a.id < b.id;
}

/** A local Date for a 'YYYY-MM-DD' key. */
function localDate(iso: string): Date {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d);
}

/**
 * The month of the cycle that holds today's week. Weeks run Monday to Sunday
 * and belong to the month of their Sunday (cycle-windows.ts), so the last days
 * of a month can already belong to the next one: December 2026 closes on
 * Sunday the 27th, and Monday the 28th is the first day of January's span.
 * Values are read only up to a cycle's closing Sunday, so a goal made in the
 * closed month could never move.
 */
export function todayCycleMonth(todayISO: string): { month: number; year: number } {
  return getExclusiveCycleForDate(localDate(todayISO));
}

/**
 * Day plan's "this month": the cycle that holds today's week, or null when
 * there is none yet (the screen then offers to set one up). Unlike
 * `resolveCurrentCycle` it never falls back to an older cycle.
 */
export function resolveTodayCycle<C extends MonthCycle>(
  cycles: readonly C[],
  objectives: readonly { cycleId: string }[],
  todayISO: string,
): C | null {
  const { month, year } = todayCycleMonth(todayISO);
  return pickMonthCycle(cycles, month, year, objectives);
}

/**
 * The cycle the Plan and Progress screens open on. Picks the current calendar
 * month's cycle (via `pickMonthCycle`), falling back to the newest cycle by date.
 */
export function resolveCurrentCycle<C extends MonthCycle>(
  cycles: readonly C[],
  objectives: readonly { cycleId: string }[] = [],
  now: Date = new Date(),
): C | null {
  if (cycles.length === 0) return null;
  const current = pickMonthCycle(cycles, now.getMonth(), now.getFullYear(), objectives);
  if (current) return current;
  const newest = cycles.reduce((latest, c) => (c.year * 12 + c.month) > (latest.year * 12 + latest.month) ? c : latest);
  return pickMonthCycle(cycles, newest.month, newest.year, objectives) ?? newest;
}
