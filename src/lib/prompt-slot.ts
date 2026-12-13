/**
 * The Day plan prompt slot (RFC 0002 §3, arbiter from RFC 0003): at most one
 * prompt per local day, chosen in priority order and pinned once shown. Any
 * action, dismissal, or the pinned prompt being handled elsewhere closes the
 * slot until tomorrow; nothing lower in the order takes its place that day.
 *
 * Pure: the device-local record (`myokr_day_plan_prompt`) is read and written
 * by prompt-store.ts, so pure-Node tests pin every rule with fixed dates.
 */
import { addDaysStr, isDateKey } from './pace';

/** RFC 0002's drift nudge, the lowest priority. */
export const DRIFT_PROMPT = 'drift';
/** RFC 0003's weekly review prompt, ahead of the drift nudge. */
export const REVIEW_PROMPT = 'weekly-review';

/** RFC 0004's cold-start prompt, the highest priority: the first week of a cycle with nothing moved. */
export const COLD_START_PROMPT = 'cold-start';

/** The prompts this build can show in the slot. */
export type SlotPromptId = typeof DRIFT_PROMPT | typeof REVIEW_PROMPT | typeof COLD_START_PROMPT;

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
  /** A plain string on disk: a record from a newer build may name a prompt this one lacks. */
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

type SlotDay =
  | { kind: 'closed' }
  | { kind: 'open' }
  | { kind: 'pinned'; promptId: string; krId: string | null };

/** Today's record alone: closed once acted on, pinned once shown, else open. */
function slotDay(state: SlotState, todayISO: string): SlotDay {
  if (state.date === todayISO) {
    if (state.outcome === 'rescued' || state.outcome === 'dismissed' || state.outcome === 'handled') {
      return { kind: 'closed' };
    }
    if (state.outcome === 'shown' && state.promptId) {
      return { kind: 'pinned', promptId: state.promptId, krId: state.krId };
    }
  }
  return { kind: 'open' };
}

function inBackoff(state: SlotState, todayISO: string): boolean {
  return !!state.weeklyUntil && todayISO < state.weeklyUntil;
}

/**
 * The prompts the slot may show today, in priority order: none once today's
 * prompt was acted on, dismissed or handled; only the pinned one once a prompt
 * showed today (none if this build cannot show it); otherwise every prompt,
 * except the drift nudge during its weekly backoff.
 */
export function slotCandidates(
  state: SlotState,
  todayISO: string,
  priority: readonly SlotPromptId[],
): SlotPromptId[] {
  const day = slotDay(state, todayISO);
  if (day.kind === 'closed') return [];
  if (day.kind === 'pinned') return priority.filter(id => id === day.promptId);
  const backoff = inBackoff(state, todayISO);
  return priority.filter(id => id !== DRIFT_PROMPT || !backoff);
}

/**
 * The prompt the slot shows: the first candidate, in priority order, that has
 * something to offer today. An open slot thus goes to the highest prompt that
 * qualifies; a pinned day has one candidate.
 */
export function pickSlotPrompt(
  candidates: readonly SlotPromptId[],
  offers: Partial<Record<SlotPromptId, unknown>>,
): SlotPromptId | null {
  return candidates.find(id => !!offers[id]) ?? null;
}

/** The prompt the slot showed earlier today and still holds, if any. */
export function pinnedPrompt(state: SlotState, todayISO: string): { promptId: string; krId: string | null } | null {
  const day = slotDay(state, todayISO);
  return day.kind === 'pinned' ? { promptId: day.promptId, krId: day.krId } : null;
}

/**
 * The first showing of a new day. The weekly backoff belongs to the drift
 * nudge alone (RFC 0003): in it, each drift showing waits a week whatever
 * happens next (only a rescue ends the backoff). Outside it, an earlier drift
 * day that was shown but not dismissed breaks the dismissal streak: "in a row"
 * counts the days the drift nudge was shown. Another prompt's day is neutral,
 * but settles that break first, since its record replaces the drift day's.
 */
export function recordShown(state: SlotState, todayISO: string, promptId: SlotPromptId, krId: string | null): SlotState {
  const shown = { ...state, date: todayISO, promptId, krId, outcome: 'shown' as const };
  if (state.weeklyUntil) {
    return promptId === DRIFT_PROMPT ? { ...shown, weeklyUntil: addDaysStr(todayISO, BACKOFF_DAYS) } : shown;
  }
  const driftDayUndismissed = state.date !== todayISO && state.promptId === DRIFT_PROMPT
    && (state.outcome === 'shown' || state.outcome === 'handled');
  return { ...shown, dismissStreak: driftDayUndismissed ? 0 : state.dismissStreak };
}

/** The pinned key result was acted on elsewhere: done for today, no rescue or dismissal counted. */
export function recordHandled(state: SlotState, todayISO: string): SlotState {
  return { ...state, date: todayISO, outcome: 'handled' };
}

/** A rescue (the prompt's action) closes the slot for today; a drift rescue also ends any backoff. */
export function recordRescued(state: SlotState, todayISO: string, promptId: SlotPromptId): SlotState {
  if (promptId !== DRIFT_PROMPT) return { ...state, date: todayISO, outcome: 'rescued' };
  return { ...state, date: todayISO, outcome: 'rescued', dismissStreak: 0, weeklyUntil: null };
}

/**
 * A dismissal closes the slot for today; the drift nudge's third in a row
 * starts its weekly backoff. Other prompts keep their own caps, so their
 * dismissals leave the streak alone.
 */
export function recordDismissed(state: SlotState, todayISO: string, promptId: SlotPromptId): SlotState {
  if (promptId !== DRIFT_PROMPT) return { ...state, date: todayISO, outcome: 'dismissed' };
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
