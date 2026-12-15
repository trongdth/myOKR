// Pure calendar and week arithmetic helpers shared by desktop UI and MCP server.
// Zero Tauri, DOM, or storage dependencies.

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export interface IsoDateParts {
  year: number;
  month: number; // 1..12
  day: number;   // 1..31
}

/**
 * Format a local Date as 'YYYY-MM-DD'.
 */
export function getLocalDateString(d: Date = new Date()): string {
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function todayKey(): string {
  return getLocalDateString();
}

/**
 * Parse and calendar-validate a strict `YYYY-MM-DD` date string (accepts real
 * leap days like `2028-02-29`, rejects `2026-02-30` and full ISO timestamps).
 */
export function parseIsoDateParts(dueDate?: string): IsoDateParts | null {
  if (typeof dueDate !== 'string') return null;
  const match = ISO_DATE_RE.exec(dueDate.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

/**
 * Signed local calendar-day delta from `now` to a `YYYY-MM-DD` dueDate
 * (`< 0` overdue, `0` due today, `> 0` future). Returns `null` when missing or
 * invalid. Uses `Date.UTC` for the calendar day numbers so neither negative
 * UTC offsets nor DST 23h/25h days shift the result by a day.
 */
export function getDaysUntilDue(dueDate?: string, now: Date = new Date()): number | null {
  const parts = parseIsoDateParts(dueDate);
  if (!parts) return null;
  const dueUtc = Date.UTC(parts.year, parts.month - 1, parts.day);
  const todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((dueUtc - todayUtc) / 86_400_000);
}

/** Parse a 'YYYY-MM-DD' key into a local-time Date (midnight). */
export function parseDateKey(key: string): Date {
  const parts = parseIsoDateParts(key);
  if (!parts) return new Date(NaN);
  return new Date(parts.year, parts.month - 1, parts.day);
}

/** Local-time Date arithmetic — day-safe across month/year boundaries. */
export function addDays(date: Date, days: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}

/** Monday (as a local Date at midnight) of the week containing `date`. */
export function getMondayOf(date: Date): Date {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const dow = d.getDay(); // 0 = Sun
  const diff = dow === 0 ? -6 : 1 - dow;
  return addDays(d, diff);
}

/** Returns the Monday of the current ISO week ('YYYY-MM-DD'). */
export function getCurrentWeekStart(now: Date = new Date()): string {
  return getLocalDateString(getMondayOf(now));
}

/** Returns the Sunday of the current ISO week ('YYYY-MM-DD'). */
export function getCurrentWeekEnd(now: Date = new Date()): string {
  return getLocalDateString(addDays(getMondayOf(now), 6));
}

/** Returns a list of recent Monday dates ('YYYY-MM-DD'), newest first. */
export function getRecentMondays(count: number = 6, now: Date = new Date()): string[] {
  const currentMonday = getMondayOf(now);
  const mondays: string[] = [];
  for (let i = 0; i < count; i++) {
    mondays.push(getLocalDateString(addDays(currentMonday, -i * 7)));
  }
  return mondays;
}

/** Returns the Sunday ('YYYY-MM-DD') for a given Monday start date. */
export function getWeekEndFromStart(startDate: string): string {
  const parts = parseIsoDateParts(startDate);
  if (!parts) return startDate;
  const d = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + 6));
  return d.toISOString().slice(0, 10);
}

/** Returns all Mondays (latest first) whose weeks overlap with the given cycle. */
export function getMondaysForCycle(cycle: { month: number; year: number }): string[] {
  const safeMonth = typeof cycle.month === 'number' && Number.isFinite(cycle.month)
    ? Math.min(11, Math.max(0, Math.floor(cycle.month)))
    : new Date().getMonth();
  const safeYear = typeof cycle.year === 'number' && Number.isFinite(cycle.year)
    ? Math.min(2100, Math.max(1970, Math.floor(cycle.year)))
    : new Date().getFullYear();

  const firstDay = new Date(Date.UTC(safeYear, safeMonth, 1));
  if (Number.isNaN(firstDay.getTime())) {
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
