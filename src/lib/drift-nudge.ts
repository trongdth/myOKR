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
  pickWorst,
  toLocalDateKey,
  type CyclePaceSnapshot,
  type CycleSpan,
  type KrPaceSummary,
  type PaceCycle,
  type PaceDailyRecord,
  type PaceHabit,
  type PaceKeyResult,
  type PaceObjective,
  type PaceReview,
  type PaceReviewEntry,
  type PaceStatus,
  type PaceTask,
} from './pace';

// ===== Input shapes (structural subsets of the storage types) =====

export type DriftCycle = PaceCycle;
export type DriftObjective = PaceObjective;
export type DriftKeyResult = PaceKeyResult & { unit?: string; confidence?: string };
export type DriftTask = PaceTask & {
  title: string;
  category?: string;
  estimatedPomodoros: number;
  completedPomodoros: number;
  createdAt?: string;
};
export type DriftHabit = PaceHabit & { name: string };
export type DriftReview = Omit<PaceReview, 'entries'> & { entries: Array<PaceReviewEntry & { confidence?: string }> };
export type DriftHistoryDay = PaceDailyRecord;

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

export type DriftRescue =
  /** Point at the habit's row in the Day plan Habits panel; writes nothing. */
  | { kind: 'show_habit'; habitId: string; habitName: string }
  /** Queue an open task already linked to the key result. */
  | { kind: 'add_to_today'; taskId: string; taskTitle: string }
  /** Relink an open task from the same-titled key result of an earlier cycle. */
  | { kind: 'move_to_cycle'; taskId: string; taskTitle: string }
  /** Create a first task for the key result. */
  | { kind: 'starter_task' };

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

function isSnoozed(snoozes: SnoozeState, cycleId: string, keyResultId: string, todayISO: string): boolean {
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

/** Categories whose tasks are never queued for the user today. */
const NOT_FOR_TODAY = new Set(['delegate', 'delete']);

function cycleOrder(c: DriftCycle): number {
  return c.year * 12 + c.month;
}

/**
 * Open tasks linked to the same-titled key result (under a same-titled
 * objective) of earlier cycles, one group per cycle, newest cycle first.
 * Cloning copies titles, so this finds the work that rolled over (ADR-0012)
 * but still counts for the old key result.
 */
function rolledOverTaskGroups(input: DriftNudgeInput, cycle: DriftCycle, kr: DriftKeyResult): string[][] {
  const objective = input.objectives.find(o => o.id === kr.objectiveId);
  if (!objective) return [];
  const title = objective.title.trim();
  const krTitle = kr.title.trim();
  const earlier = input.cycles
    .filter(c => cycleOrder(c) < cycleOrder(cycle))
    .sort((a, b) => cycleOrder(b) - cycleOrder(a));
  const groups: string[][] = [];
  for (const c of earlier) {
    const objIds = new Set(input.objectives.filter(o => o.cycleId === c.id && o.title.trim() === title).map(o => o.id));
    const krIds = new Set(input.keyResults.filter(k => objIds.has(k.objectiveId) && k.title.trim() === krTitle).map(k => k.id));
    const ids = input.tasks
      .filter(t => t.keyResultId && krIds.has(t.keyResultId) && !t.isCompleted && !NOT_FOR_TODAY.has(t.category ?? ''))
      .map(t => t.id);
    if (ids.length > 0) groups.push(ids);
  }
  return groups;
}

/**
 * The user already acted on this key result today: a linked task is in today's
 * plan, was completed today, had a focus session today, was skipped today (a
 * skip is a decision the strip never undoes), or is the active Session task.
 */
function actedOnToday(input: DriftNudgeInput, linkedIds: Set<string>, rolledIds: string[]): boolean {
  const { todayISO, plan } = input;
  if (plan.taskIds.some(id => linkedIds.has(id))) return true;
  if (plan.skippedIds.some(id => linkedIds.has(id) || rolledIds.includes(id))) return true;
  if (input.activeTaskId && linkedIds.has(input.activeTaskId)) return true;
  for (const t of input.tasks) {
    if (linkedIds.has(t.id) && t.isCompleted && t.completedAt && toLocalDateKey(t.completedAt) === todayISO) return true;
  }
  const day = input.history.find(d => d.date === todayISO);
  return !!day && day.sessions.some(s => s.type === 'focus' && s.completed && !!s.taskId && linkedIds.has(s.taskId));
}

/** The task already has focus work: a completed pomodoro or a completed focus session. */
function hasLoggedFocus(input: DriftNudgeInput, task: DriftTask): boolean {
  if (task.completedPomodoros > 0) return true;
  return input.history.some(day => day.sessions.some(s => s.type === 'focus' && s.completed && s.taskId === task.id));
}

function rescueFor(input: DriftNudgeInput, kr: DriftKeyResult, rolledGroups: string[][]): DriftRescue {
  const byId = new Map(input.tasks.map(t => [t.id, t]));
  const inPlan = new Set(input.plan.taskIds);
  const skipped = new Set(input.plan.skippedIds);
  const pick = (eligible: (t: DriftTask) => boolean): DriftTask | undefined => {
    for (const id of input.rankedOpenTaskIds) {
      const t = byId.get(id);
      if (t && !t.isCompleted && !NOT_FOR_TODAY.has(t.category ?? '') && !skipped.has(t.id) && eligible(t)) {
        return t;
      }
    }
    return undefined;
  };
  const own = pick(t => t.keyResultId === kr.id && !inPlan.has(t.id));
  if (own) return { kind: 'add_to_today', taskId: own.id, taskTitle: own.title };
  // A rolled-over task often sits in today's plan already: moving it still helps,
  // because only then does its work count for this cycle's key result. The
  // newest earlier cycle goes first; Day plan rank breaks ties within a cycle.
  // Focus key results count a task's whole session history, so moving a task
  // that already has focus work would carry that work over: into this key
  // result, and out of the closed cycle's. Either side counting focus is
  // enough to keep a worked task where it is.
  const countsFocus = (mode: string | undefined) => mode === 'focus_hours' || mode === 'focus_pomodoros';
  const krById = new Map(input.keyResults.map(k => [k.id, k]));
  const movable = (t: DriftTask) => {
    if (!hasLoggedFocus(input, t)) return true;
    const from = t.keyResultId ? krById.get(t.keyResultId) : undefined;
    return !countsFocus(kr.completionMode) && !countsFocus(from?.completionMode);
  };
  for (const group of rolledGroups) {
    const rolled = pick(t => group.includes(t.id) && movable(t));
    if (rolled) return { kind: 'move_to_cycle', taskId: rolled.id, taskTitle: rolled.title };
  }
  return { kind: 'starter_task' };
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

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isDateKey(v: unknown): v is string {
  return typeof v === 'string' && DATE_RE.test(v);
}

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

// ===== Prompt slot day record (device-local `myokr_day_plan_prompt`) =====

/**
 * shown: on screen, no action yet. rescued / dismissed: the user used the strip.
 * handled: the pinned key result got acted on elsewhere, so the slot is done
 * for the day without counting as a rescue or a dismissal.
 */
export type SlotOutcome = 'shown' | 'rescued' | 'dismissed' | 'handled';
const SLOT_OUTCOMES: readonly SlotOutcome[] = ['shown', 'rescued', 'dismissed', 'handled'];

export interface SlotState {
  v: 1;
  /** Local date of the prompt the slot last showed. */
  date: string | null;
  promptId: string | null;
  krId: string | null;
  outcome: SlotOutcome | null;
  /** Dismissals in a row, counted over the days the slot was shown. */
  dismissStreak: number;
  /** Weekly backoff: the slot stays closed while today is before this date. */
  weeklyUntil: string | null;
}

export const EMPTY_SLOT: SlotState = {
  v: 1, date: null, promptId: null, krId: null, outcome: null, dismissStreak: 0, weeklyUntil: null,
};

/** After this many dismissals in a row the slot shows at most once a week. */
const BACKOFF_AFTER_DISMISSALS = 3;
const BACKOFF_DAYS = 7;

export type SlotStatus =
  | { kind: 'closed' }
  | { kind: 'open' }
  | { kind: 'pinned'; promptId: string; krId: string | null };

/**
 * One prompt per local day: once shown, the slot keeps that prompt (pinned);
 * any rescue, dismissal, or the pinned key result being handled elsewhere
 * closes it until tomorrow; the weekly backoff keeps it closed in between.
 */
export function slotStatus(state: SlotState, todayISO: string): SlotStatus {
  if (state.date === todayISO) {
    if (state.outcome === 'rescued' || state.outcome === 'dismissed' || state.outcome === 'handled') {
      return { kind: 'closed' };
    }
    if (state.outcome === 'shown' && state.promptId) {
      return { kind: 'pinned', promptId: state.promptId, krId: state.krId };
    }
  }
  if (state.weeklyUntil && todayISO < state.weeklyUntil) return { kind: 'closed' };
  return { kind: 'open' };
}

/**
 * The first showing of a new day. In the weekly backoff each showing waits a
 * week whatever happens next (only a rescue ends the backoff). Outside it, an
 * earlier day that was shown but not dismissed breaks the dismissal streak:
 * "in a row" counts the days the slot was shown.
 */
export function recordShown(state: SlotState, todayISO: string, promptId: string, krId: string | null): SlotState {
  if (state.weeklyUntil) {
    return { ...state, date: todayISO, promptId, krId, outcome: 'shown', weeklyUntil: addDaysStr(todayISO, BACKOFF_DAYS) };
  }
  const brokeStreak = state.date !== todayISO && (state.outcome === 'shown' || state.outcome === 'handled');
  return {
    ...state,
    date: todayISO,
    promptId,
    krId,
    outcome: 'shown',
    dismissStreak: brokeStreak ? 0 : state.dismissStreak,
  };
}

/** The pinned key result was acted on elsewhere: done for today, no rescue or dismissal counted. */
export function recordHandled(state: SlotState, todayISO: string): SlotState {
  return { ...state, date: todayISO, outcome: 'handled' };
}

/** A rescue closes the slot for today and ends any backoff. */
export function recordRescued(state: SlotState, todayISO: string): SlotState {
  return { ...state, date: todayISO, outcome: 'rescued', dismissStreak: 0, weeklyUntil: null };
}

/** A dismissal closes the slot for today; the third in a row starts the weekly backoff. */
export function recordDismissed(state: SlotState, todayISO: string): SlotState {
  const dismissStreak = state.dismissStreak + 1;
  return {
    ...state,
    date: todayISO,
    outcome: 'dismissed',
    dismissStreak,
    weeklyUntil: dismissStreak >= BACKOFF_AFTER_DISMISSALS ? addDaysStr(todayISO, BACKOFF_DAYS) : null,
  };
}

/** Tolerant read: anything malformed or of another version reads as empty. */
export function parseSlot(raw: string | null): SlotState {
  if (!raw) return EMPTY_SLOT;
  try {
    const p = JSON.parse(raw) as Partial<Record<keyof SlotState, unknown>>;
    if (!p || p.v !== 1) return EMPTY_SLOT;
    const outcome = SLOT_OUTCOMES.includes(p.outcome as SlotOutcome) ? (p.outcome as SlotOutcome) : null;
    const streak = typeof p.dismissStreak === 'number' && Number.isFinite(p.dismissStreak) && p.dismissStreak > 0
      ? Math.floor(p.dismissStreak)
      : 0;
    return {
      v: 1,
      date: isDateKey(p.date) ? p.date : null,
      promptId: typeof p.promptId === 'string' ? p.promptId : null,
      krId: typeof p.krId === 'string' ? p.krId : null,
      outcome,
      dismissStreak: streak,
      weeklyUntil: isDateKey(p.weeklyUntil) ? p.weeklyUntil : null,
    };
  } catch {
    return EMPTY_SLOT;
  }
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
