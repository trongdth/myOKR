/**
 * Device-local stores for the Day plan prompt slot (RFC 0002, RFC 0003) and for
 * First-Win setup, the cold-start prompt and the first-progress line (RFC 0004). Thin
 * adapters over the pure parse functions. Persistence rule 8: every
 * localStorage access is wrapped, and an in-memory copy keeps the slot
 * dismissible for this session even when a write fails (quota, privacy mode).
 */
import { parseSnoozes, type SnoozeState } from './drift-nudge';
import { parseSlot, type SlotState } from './prompt-slot';
import { parseReviewNudgeState, type ReviewNudgeState } from './review-nudge';
import { parseFirstWinState, type FirstWinState } from './first-win';

const SNOOZE_KEY = 'myokr_drift_nudge_dismissed';
const SLOT_KEY = 'myokr_day_plan_prompt';
const REVIEW_KEY = 'myokr_review_nudge_state';
const FIRST_WIN_KEY = 'myokr_first_win_state';

const memory = new Map<string, string>();

function read(key: string): string | null {
  if (memory.has(key)) return memory.get(key) ?? null;
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: unknown): void {
  const raw = JSON.stringify(value);
  memory.set(key, raw);
  try {
    localStorage.setItem(key, raw);
  } catch (e) {
    console.error(`Failed to save ${key}`, e);
  }
}

export function loadSnoozes(): SnoozeState {
  return parseSnoozes(read(SNOOZE_KEY));
}

export function saveSnoozes(state: SnoozeState): void {
  write(SNOOZE_KEY, state);
}

export function loadSlot(): SlotState {
  return parseSlot(read(SLOT_KEY));
}

export function saveSlot(state: SlotState): void {
  write(SLOT_KEY, state);
}

export function loadReviewNudgeState(): ReviewNudgeState {
  return parseReviewNudgeState(read(REVIEW_KEY));
}

export function saveReviewNudgeState(state: ReviewNudgeState): void {
  write(REVIEW_KEY, state);
}

export function loadFirstWinState(): FirstWinState {
  return parseFirstWinState(read(FIRST_WIN_KEY));
}

export function saveFirstWinState(state: FirstWinState): void {
  write(FIRST_WIN_KEY, state);
}
