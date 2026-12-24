// Pure shared validation bounds, date helpers, and canonicalized-ID resolution
// used by both `src/lib/mcp-write-handler.ts` (WebView) and `mcp-server/`.
// Zero Tauri, DOM, Node, or third-party imports (checked by tsconfig.pure.json).

import { getLocalDateString, parseIsoDateParts } from './date-utils';
import { canonicalizeId } from './normalizers';

export const WRITE_CAPS = {
  TITLE_MAX: 300,
  NOTES_MAX: 32_000,
  DESCRIPTION_MAX: 1_000,
  REWARD_MAX: 500,
  UNIT_MAX: 60,
  TODO_TEXT_MAX: 300,
  COMMENT_TEXT_MAX: 500,
  PROMPT_ANSWER_MAX: 4_000,
  ONE_CHANGE_MAX: 500,
  HABIT_NAME_MAX: 200,
  ESTIMATE_MIN: 0,
  ESTIMATE_MAX: 20,
  MAX_TODOS_PER_OP: 50,
  MAX_COMMENTS_PER_OP: 20,
  MAX_LINK_ASSIGNMENTS: 100,
  MAX_DAY_PLAN_IDS: 50,
  MAX_REVIEW_ENTRIES: 100,
  MAX_REVIEW_PROMPTS: 30,
  MAX_ID_CHARS: 160,
  MAX_KR_TARGET: 100_000,
  BRIDGE_TIMEOUT_MS: 15_000,
  MAX_BODY_BYTES: 262_144, // 256 KB
} as const;

export const SYNTHETIC_MISSING_ID_RE = /^missing-(cycle|objective|kr|task|habit|review|todo|comment)-\d+$/;

export class WriteValidationError extends Error {
  readonly code: string;

  constructor(message: string, code = 'INVALID_INPUT') {
    super(message);
    this.name = 'WriteValidationError';
    this.code = code;
  }
}

export function isSyntheticMissingId(id: string): boolean {
  return SYNTHETIC_MISSING_ID_RE.test(id.trim());
}

/**
 * Resolve an incoming entity ID (possibly canonicalized to `<prefix>~<hash>~<len>`
 * by RFC 0005 `loader.ts`) back to the exact stored ID inside `items`.
 */
export function resolveEntityId<T>(
  items: readonly T[],
  candidateId: string,
  getId: (item: T) => string,
  kindLabel = 'entity',
): string | null {
  const trimmed = candidateId.trim();
  if (!trimmed) {
    throw new WriteValidationError(`${kindLabel} ID must not be empty.`);
  }
  if (isSyntheticMissingId(trimmed)) {
    throw new WriteValidationError(
      `Cannot target synthetic ${kindLabel} ID "${trimmed}" (record lacks a persistent ID in Automerge).`,
      'SYNTHETIC_ID',
    );
  }

  for (const item of items) {
    const rawId = getId(item);
    if (rawId === trimmed) return rawId;
  }

  if (trimmed.includes('~')) {
    let matched: string | null = null;
    for (const item of items) {
      const rawId = getId(item);
      if (!rawId) continue;
      if (canonicalizeId(rawId, { maxIdChars: WRITE_CAPS.MAX_ID_CHARS }) === trimmed) {
        if (matched !== null && matched !== rawId) {
          throw new WriteValidationError(
            `Ambiguous canonicalized ${kindLabel} ID "${trimmed}".`,
            'AMBIGUOUS_ID',
          );
        }
        matched = rawId;
      }
    }
    if (matched !== null) return matched;
  }

  return null;
}

/** Refuses a new item whose ID is taken. Leaving it out would look as if it was created. */
export function assertIdIsFree<T>(
  items: readonly T[],
  id: string,
  getId: (item: T) => string,
  kindLabel: string,
): void {
  if (items.some((item) => getId(item) === id)) {
    throw new WriteValidationError(`${kindLabel} ID already exists: ${id}`, 'CONFLICT');
  }
}

export function isValidCalendarDate(dateISO: string): boolean {
  return typeof dateISO === 'string' && dateISO.trim() === dateISO && parseIsoDateParts(dateISO) !== null;
}

export function assertValidCalendarDate(dateISO: string, fieldName = 'date'): void {
  if (!isValidCalendarDate(dateISO)) {
    throw new WriteValidationError(`${fieldName} must be a valid calendar date in YYYY-MM-DD format.`);
  }
}

export function assertNotFutureCalendarDate(
  dateISO: string,
  todayISO: string = getLocalDateString(),
  fieldName = 'date',
): void {
  assertValidCalendarDate(dateISO, fieldName);
  if (dateISO > todayISO) {
    throw new WriteValidationError(
      `${fieldName} (${dateISO}) cannot be in the future (today is ${todayISO}).`,
      'FUTURE_DATE_FORBIDDEN',
    );
  }
}

export function assertBoundedString(
  value: unknown,
  fieldName: string,
  maxLen: number,
  opts: { allowEmpty?: boolean } = {},
): string {
  if (typeof value !== 'string') {
    throw new WriteValidationError(`${fieldName} must be a string.`);
  }
  const trimmed = opts.allowEmpty ? value : value.trim();
  if (!opts.allowEmpty && trimmed.length === 0) {
    throw new WriteValidationError(`${fieldName} must not be empty.`);
  }
  if (value.length > maxLen) {
    throw new WriteValidationError(`${fieldName} exceeds max length of ${maxLen} characters.`);
  }
  return opts.allowEmpty ? value : trimmed;
}

export function assertFiniteRange(
  value: unknown,
  fieldName: string,
  min: number,
  max: number,
  opts: { integer?: boolean } = {},
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new WriteValidationError(`${fieldName} must be a finite number.`);
  }
  if (opts.integer && !Number.isInteger(value)) {
    throw new WriteValidationError(`${fieldName} must be an integer.`);
  }
  if (value < min || value > max) {
    throw new WriteValidationError(`${fieldName} must be between ${min} and ${max}.`);
  }
  return value;
}
