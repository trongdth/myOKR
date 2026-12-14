/**
 * RFC 0002 drift nudge: the pure selector behind the Day plan prompt slot.
 *
 * Picks at most one key result that is falling behind its Pace marker and the
 * one-click rescue to offer for it. Everything here is derived from plain data
 * the caller passes in; there are no storage imports, so pure-Node tests can
 * pin every rule with fixed dates (mirrors pace.ts).
 */
import {
  addDaysStr,
  diffDays,
  getCycleElapsedPercent,
  getPaceStatus,
  getProjectedLanding,
  isDateKey,
  pickWorst,
  toLocalDateKey,
  type CyclePaceSnapshot,
  type CycleSpan,
  type KrPaceSummary,
  type PaceHabit,
  type PaceReview,
  type PaceReviewEntry,
  type PaceStatus,
} from './pace';
import {
  actedOnToday,
  rescueFor,
  rolledOverTaskGroups,
  type KrRescue,
  type RescueCycle,
  type RescueHistoryDay,
  type RescueKeyResult,
  type RescueObjective,
  type RescueTask,
} from './kr-rescue';

// ===== Input shapes (structural subsets of the storage types) =====

export type DriftCycle = RescueCycle;
export type DriftObjective = RescueObjective;
export type DriftKeyResult = RescueKeyResult;
export type DriftTask = RescueTask;
export type DriftHabit = PaceHabit & { name: string };
export type DriftReview = Omit<PaceReview, 'entries'> & { entries: Array<PaceReviewEntry & { confidence?: string }> };
export type DriftHistoryDay = RescueHistoryDay;

export interface SnoozeEntry {
  /** First local date the key result may show again. */
  snoozeUntil: string;
  /** Snoozes so far this cycle; drives the 1 → 3 → 7 day ladder. */
  count: number;
}

export interface SnoozeState {
  v: 1;
  /** Keyed `${cycleId}:${keyResultId}`. */
  entries: Record<string, SnoozeEntry>;
}

export const EMPTY_SNOOZES: SnoozeState = { v: 1, entries: {} };

export interface DriftNudgeInput {
  /** Local calendar date, 'YYYY-MM-DD'. */
  todayISO: string;
  /** The active cycle's snapshot from computeCyclePaceSnapshot (RFC 0001). */
  snapshot: CyclePaceSnapshot;
  cycle: DriftCycle | null;
  cycles: DriftCycle[];
  objectives: DriftObjective[];
  keyResults: DriftKeyResult[];
  tasks: DriftTask[];
  habits: DriftHabit[];
  reviews: DriftReview[];
  history: DriftHistoryDay[];
  /** Today's plan: the displayed queue and the tasks skipped today. */
  plan: { taskIds: string[]; skippedIds: string[] };
  /** Open tasks in Day plan rank order (rankTasks), skipped tasks excluded. */
  rankedOpenTaskIds: string[];
  activeTaskId: string | null;
  /** Today's Pomodoro budget is used up. */
  budgetUsedUp: boolean;
  snoozes: SnoozeState;
  /** The key result the slot pinned earlier today, if any. */
  pinnedKrId?: string | null;
}

export type DriftRescue = KrRescue;

export interface DriftNudge {
  /** The local date this nudge was computed for; handlers re-check it. */
  dateISO: string;
  cycleId: string;
  krId: string;
  krTitle: string;
  objectiveId: string;
  paceStatus: Extract<PaceStatus, 'behind_pace' | 'at_risk'>;
  /** 0% progress: the status label renders neutral grey (ADR-0020). */
  zero: boolean;
  /** Forward-looking copy in the key result's units. */
  summary: string;
  rescue: DriftRescue;
}

// ===== Rules =====

/** No nudge before the Pace marker reaches this percentage. */
const GATE_MARKER_PCT = 25;
/** Days that must pass since the 1st of the cycle month (the span can start up to 6 days earlier). */
const GATE_DAYS = 7;
/** A key result younger than this is never nudged. */
const MIN_KR_AGE_DAYS = 7;
/** An On track score from a review completed within this many days is respected. */
const ON_TRACK_RESPECT_DAYS = 14;

export function snoozeKey(cycleId: string, keyResultId: string): string {
  return `${cycleId}:${keyResultId}`;
}

export function isSnoozed(snoozes: SnoozeState, cycleId: string, keyResultId: string, todayISO: string): boolean {
  const entry = snoozes.entries[snoozeKey(cycleId, keyResultId)];
  return !!entry && todayISO < entry.snoozeUntil;
}

/** The latest completed review's Confidence for this key result is On track and recent. */
function scoredOnTrack(reviews: DriftReview[], keyResultId: string, todayISO: string): boolean {
  let latest: { completedAt: string; confidence?: string } | null = null;
  for (const review of reviews) {
    if (!review.completedAt) continue;
    const entry = review.entries.find(e => e.keyResultId === keyResultId);
    if (!entry) continue;
    if (!latest || review.completedAt > latest.completedAt) {
      latest = { completedAt: review.completedAt, confidence: entry.confidence };
    }
  }
  if (!latest || latest.confidence !== 'on_track') return false;
  return diffDays(toLocalDateKey(latest.completedAt), todayISO) <= ON_TRACK_RESPECT_DAYS;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** 'YYYY-MM-01' of the cycle's calendar month: the day the cycle becomes active. */
function firstOfCycleMonth(cycle: DriftCycle): string {
  return `${cycle.year}-${pad2(cycle.month + 1)}-01`;
}

/** Remaining weeks, counted the way computeWhyRows counts them (never below 1). */
function weeksLeft(span: CycleSpan, todayISO: string): number {
  const totalWeeks = Math.max(span.totalWeeks, 1);
  const elapsedDays = Math.max(0, diffDays(span.start, todayISO));
  return Math.max(totalWeeks - Math.floor(elapsedDays / 7), 1);
}

/**
 * "4 essays". No singular form is needed: a nudged key result is at least one
 * whole unit behind, so before the cycle closes at least 2 units remain.
 */
function formatAmount(n: number, unit: string | undefined): string {
  const u = (unit ?? '').trim();
  if (!u) return String(n);
  if (u === '%') return `${n}%`;
  return `${n} ${u}`;
}

function summaryFor(kr: DriftKeyResult, value: number, span: CycleSpan, todayISO: string): string {
  const remaining = Math.max(0, Math.ceil(kr.targetValue - value - 1e-9));
  const weeks = weeksLeft(span, todayISO);
  return `${formatAmount(remaining, kr.unit)} to go, ${weeks} ${weeks === 1 ? 'week' : 'weeks'} left.`;
}

/**
 * The Pace marker over the days a habit tick can count: ticks count only inside
 * the cycle's calendar month, while the span can start up to 6 days earlier.
 * Measuring a habit against the whole span flags a perfect streak as behind.
 */
function countableMarkerPct(span: CycleSpan, cycle: DriftCycle, todayISO: string): number {
  const first = firstOfCycleMonth(cycle);
  return getCycleElapsedPercent({ ...span, start: first > span.start ? first : span.start }, todayISO);
}

/** No tick yesterday and none the day before: the habit has lapsed. */
function habitLapsed(habit: DriftHabit, todayISO: string): boolean {
  return !habit.ticks.includes(addDaysStr(todayISO, -1)) && !habit.ticks.includes(addDaysStr(todayISO, -2));
}

/** The one key result to nudge today, with its rescue, or null when nothing should show. */
export function selectDriftNudge(input: DriftNudgeInput): DriftNudge | null {
  const { todayISO, snapshot, cycle } = input;
  const span = snapshot.span;
  if (!cycle || !span || snapshot.closed) return null;
  if (snapshot.markerPct < GATE_MARKER_PCT) return null;
  if (diffDays(firstOfCycleMonth(cycle), todayISO) < GATE_DAYS) return null;

  const krById = new Map(input.keyResults.map(kr => [kr.id, kr]));
  const candidates: Candidate[] = [];
  for (const objective of snapshot.objectives) {
    for (const summary of objective.krs) {
      // The slot pins its key result for the day: when it stops qualifying,
      // nothing else takes its place until tomorrow.
      if (input.pinnedKrId && summary.id !== input.pinnedKrId) continue;
      const status = snapshot.krPaceMap.get(summary.id);
      if (status !== 'behind_pace' && status !== 'at_risk') continue;
      const kr = krById.get(summary.id);
      if (!kr) continue;
      // Manual values change only at reviews; the weekly review owns them.
      if (kr.completionMode === 'manual') continue;
      if (diffDays(toLocalDateKey(kr.createdAt), todayISO) < MIN_KR_AGE_DAYS) continue;

      let paceStatus: 'behind_pace' | 'at_risk' = status;
      let markerPct = snapshot.markerPct;
      let habit: DriftHabit | undefined;
      if (kr.completionMode === 'habit') {
        habit = kr.habitId ? input.habits.find(h => h.id === kr.habitId) : undefined;
        if (!habit) continue; // no habit, no rescue can move it
        if (habit.ticks.includes(todayISO) || !habitLapsed(habit, todayISO)) continue;
        markerPct = countableMarkerPct(span, cycle, todayISO);
        const habitStatus = getPaceStatus(summary.pct, markerPct);
        if (habitStatus !== 'behind_pace' && habitStatus !== 'at_risk') continue;
        paceStatus = habitStatus;
      } else if (input.budgetUsedUp) {
        continue; // today's Pomodoro budget is spent: only habit nudges show
      }

      // At least one whole unit behind the Pace marker (binary KRs wait until the end).
      const expected = (kr.targetValue * markerPct) / 100;
      if (expected - summary.value < 1) continue;
      if (scoredOnTrack(input.reviews, kr.id, todayISO)) continue;
      if (isSnoozed(input.snoozes, cycle.id, kr.id, todayISO)) continue;
      const linkedIds = new Set(input.tasks.filter(t => t.keyResultId === kr.id).map(t => t.id));
      const rolledGroups = rolledOverTaskGroups(input, cycle, kr);
      if (actedOnToday(input, linkedIds, rolledGroups.flat())) continue;
      candidates.push({ kr, summary, paceStatus, markerPct, habit, rolledGroups });
    }
  }

  const chosen = pickCandidate(candidates, span, todayISO);
  if (!chosen) return null;
  const { kr, summary, habit } = chosen;
  return {
    dateISO: todayISO,
    cycleId: cycle.id,
    krId: kr.id,
    krTitle: kr.title,
    objectiveId: summary.objectiveId,
    paceStatus: chosen.paceStatus,
    zero: summary.pct === 0,
    summary: summaryFor(kr, summary.value, span, todayISO),
    rescue: habit
      ? { kind: 'show_habit', habitId: habit.id, habitName: habit.name }
      : rescueFor(input, kr, chosen.rolledGroups),
  };
}

interface Candidate {
  kr: DriftKeyResult;
  summary: KrPaceSummary;
  paceStatus: 'behind_pace' | 'at_risk';
  /** The marker this key result is judged against (countable days for habits). */
  markerPct: number;
  habit?: DriftHabit;
  /** Rolled-over open tasks, one group per earlier cycle, newest first. */
  rolledGroups: string[][];
}

/** The last 7 days of the span, closing Sunday included. */
const FINAL_WEEK_DAYS = 7;

/**
 * Lowest projected landing first (ties: most behind, then list order). In the
 * final week a 0% key result can no longer be rescued, so 0% drops out and the
 * smallest remaining gap goes first: the nudge then finishes something.
 */
function pickCandidate(candidates: Candidate[], span: CycleSpan, todayISO: string): Candidate | null {
  if (todayISO >= addDaysStr(span.end, -(FINAL_WEEK_DAYS - 1))) {
    let best: Candidate | null = null;
    for (const c of candidates) {
      if (c.summary.pct === 0) continue;
      if (!best || 100 - c.summary.pct < 100 - best.summary.pct) best = c;
    }
    return best;
  }
  const worst = pickWorst(candidates.map(c => ({
    kind: 'kr' as const,
    id: c.kr.id,
    objectiveId: c.summary.objectiveId,
    progressPct: c.summary.pct,
    landing: getProjectedLanding(c.summary.pct, c.markerPct, false),
  })));
  return worst ? candidates.find(c => c.kr.id === worst.id) ?? null : null;
}

// ===== Snooze store (device-local `myokr_drift_nudge_dismissed`) =====

/** Days hidden by the 1st, 2nd, and 3rd-or-later "Not today" on one key result. */
const SNOOZE_LADDER_DAYS = [1, 3, 7];

/** Tolerant read: anything malformed or of another version reads as empty. */
export function parseSnoozes(raw: string | null): SnoozeState {
  if (!raw) return EMPTY_SNOOZES;
  try {
    const parsed = JSON.parse(raw) as { v?: unknown; entries?: unknown };
    if (!parsed || parsed.v !== 1 || !parsed.entries || typeof parsed.entries !== 'object') return EMPTY_SNOOZES;
    const entries: Record<string, SnoozeEntry> = {};
    for (const [key, value] of Object.entries(parsed.entries as Record<string, unknown>)) {
      const e = value as { snoozeUntil?: unknown; count?: unknown } | null;
      if (e && isDateKey(e.snoozeUntil) && typeof e.count === 'number' && Number.isFinite(e.count) && e.count > 0) {
        entries[key] = { snoozeUntil: e.snoozeUntil, count: Math.floor(e.count) };
      }
    }
    return { v: 1, entries };
  } catch {
    return EMPTY_SNOOZES;
  }
}

/**
 * Snooze a key result for the next rung of the ladder (1, 3, then 7 days).
 * Pruning happens only here, on write, when the active cycle is known: other
 * cycles' entries go, while this cycle's stay even after they expire, so the
 * ladder keeps its count.
 */
export function applySnooze(state: SnoozeState, cycleId: string, keyResultId: string, todayISO: string): SnoozeState {
  const prefix = `${cycleId}:`;
  const entries: Record<string, SnoozeEntry> = {};
  for (const [key, entry] of Object.entries(state.entries)) {
    if (key.startsWith(prefix)) entries[key] = entry;
  }
  const key = snoozeKey(cycleId, keyResultId);
  const count = (entries[key]?.count ?? 0) + 1;
  const days = SNOOZE_LADDER_DAYS[Math.min(count, SNOOZE_LADDER_DAYS.length) - 1];
  entries[key] = { snoozeUntil: addDaysStr(todayISO, days), count };
  return { v: 1, entries };
}

// ===== Copy helpers =====

const WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * 'Thu, 18 Jun' for a local 'YYYY-MM-DD' date: day before month, like the Day
 * plan header ("Wednesday, 17 Jun"), and locale-independent.
 */
export function formatDayLabel(dateISO: string): string {
  const [y, m, d] = dateISO.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  return `${WEEKDAY_SHORT[date.getDay()]}, ${d} ${MONTH_SHORT[m - 1]}`;
}
