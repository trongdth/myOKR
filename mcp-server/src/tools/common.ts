import crypto from 'node:crypto';
import { z } from 'zod';
import { getExclusiveCycleForDate } from '../../../src/lib/cycle-windows';
import { getLocalDateString, parseDateKey, parseIsoDateParts } from '../../../src/lib/date-utils';
import type { AppState, KeyResult, OKRCycle, Objective, WeeklyReview } from '../../../src/lib/domain-types';
import { WRITE_CAPS } from '../../../src/lib/mcp-write-validation';
import { pickMonthCycle, resolveCurrentCycle } from '../../../src/lib/month-cycle';
import { cycleDisplayName } from '../../../src/lib/okr-pure';
import { addDaysStr, toLocalDateKey } from '../../../src/lib/pace';
import { weekStartOf } from '../../../src/lib/review-nudge';
import { weekReviewState, type WeekReviewState } from '../../../src/lib/review-weeks';
import { BridgeHttpError, BridgeUnavailableError, callBridgeWrite } from '../bridge-client';
import { LoaderError, clearLoaderCache, loadMyOkrState, type LoadedStateResult } from '../loader';

export const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export const WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

export const DELETE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export const idempotencyKeySchema = z
  .string()
  .trim()
  .min(8, 'idempotencyKey must be at least 8 characters')
  .max(128, 'idempotencyKey must be at most 128 characters')
  .optional()
  .describe('Optional client-generated idempotency key (auto-generated if omitted)');

export const deleteConfirmSchema = z
  .literal(true)
  .describe('Explicit safety confirmation required for delete operations (must be true)');

export const CAP_SHORT = 200;
export const CAP_TITLE = 300;
export const CAP_UNIT = 60;
export const CAP_ONE_CHANGE = 500;
export const CAP_TEXT = 1000;
export const CAP_LONG_TEXT = 4000;
export const MAX_RESPONSE_BYTES = 200 * 1024;

export const isoDateSchema = z.string().refine(
  (val) => parseIsoDateParts(val) !== null && val.trim() === val,
  { message: 'Must be a valid calendar date in YYYY-MM-DD format' },
);

export const mondayIsoDateSchema = isoDateSchema.refine(
  (val) => parseDateKey(val).getDay() === 1,
  { message: 'Must be a Monday in YYYY-MM-DD format' },
);

export const idSchema = z.string().trim().min(1, 'ID must not be empty').max(160);

export const promptIdSchema = z
  .string()
  .trim()
  .min(1, 'ID must not be empty')
  .max(160)
  .regex(/^[A-Za-z0-9._~-]+$/, 'ID must contain only alphanumeric characters, dots, underscores, tildes, or hyphens');

export class ToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolInputError';
  }
}

export function resolveToday(todayArg?: string): { todayISO: string; todayDate: Date } {
  const todayISO = todayArg ?? getLocalDateString();
  return { todayISO, todayDate: parseDateKey(todayISO) };
}

export function truncateText(raw: string, maxChars: number): { text: string; length: number; truncated: boolean } {
  const length = raw.length;
  if (length <= maxChars) return { text: raw, length, truncated: false };
  let end = Math.max(0, maxChars);
  if (end > 0) {
    const code = raw.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end--;
    }
  }
  return { text: raw.slice(0, end), length, truncated: true };
}

export function capText(raw: string, maxChars = CAP_TITLE): string {
  return truncateText(raw, maxChars).text;
}

export function jsonResult(payload: unknown) {
  const text = JSON.stringify(payload);
  if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) {
    throw new ToolInputError(
      'Response exceeds 200 KiB size budget. Narrow your query with cycleId, status, limit/offset, or a smaller notesMaxChars.',
    );
  }
  return {
    content: [{ type: 'text' as const, text }],
  };
}

export function errorResult(message: string) {
  return {
    isError: true as const,
    content: [{ type: 'text' as const, text: message }],
  };
}

export type ReadHandler<TArgs> = (loaded: LoadedStateResult, args: TArgs) => unknown | Promise<unknown>;

export function withReadState<TArgs>(fn: ReadHandler<TArgs>) {
  return async (args: TArgs) => {
    try {
      const loaded = await loadMyOkrState();
      const payload = await fn(loaded, args);
      return jsonResult(payload);
    } catch (err) {
      if (err instanceof ToolInputError || err instanceof LoaderError) {
        return errorResult(err.message);
      }
      const msg = err instanceof Error ? err.message : String(err);
      return errorResult(`Unexpected MCP read error: ${msg}`);
    }
  };
}

export function withWriteBridge<TArgs extends { idempotencyKey?: string }>(
  op: string,
  mapParams: (args: TArgs) => unknown = (args) => {
    const { idempotencyKey: _ignored, ...rest } = args;
    return rest;
  },
) {
  return async (args: TArgs) => {
    try {
      const idempotencyKey = args.idempotencyKey ?? crypto.randomUUID();
      const params = mapParams(args);
      const payload = await callBridgeWrite(op, params, idempotencyKey);
      clearLoaderCache();
      return jsonResult(payload);
    } catch (err) {
      if (
        err instanceof ToolInputError
        || err instanceof BridgeUnavailableError
        || err instanceof BridgeHttpError
      ) {
        return errorResult(err.message);
      }
      const msg = err instanceof Error ? err.message : String(err);
      return errorResult(`Unexpected MCP write error: ${msg}`);
    }
  };
}

export { WRITE_CAPS };

export function requireCycleIfGiven(cycles: readonly OKRCycle[], cycleId?: string): OKRCycle | null {
  if (cycleId === undefined) return null;
  const found = cycles.find((c) => c.id === cycleId);
  if (!found) {
    throw new ToolInputError(`Cycle not found: ${cycleId}`);
  }
  return found;
}

export function resolvePlanCycle(
  state: Readonly<AppState>,
  todayDate: Date,
  cycleId?: string,
): OKRCycle | null {
  return requireCycleIfGiven(state.cycles, cycleId)
    ?? resolveCurrentCycle(state.cycles, state.objectives, todayDate);
}

export function sortCyclesNewestFirst(cycles: readonly OKRCycle[]): OKRCycle[] {
  return cycles
    .slice()
    .sort((a, b) => (b.year * 12 + b.month) - (a.year * 12 + a.month) || a.id.localeCompare(b.id));
}

export function assertMonday(dateISO: string, fieldName = 'weekStart'): void {
  const d = parseDateKey(dateISO);
  if (Number.isNaN(d.getTime()) || d.getDay() !== 1) {
    throw new ToolInputError(`${fieldName} must be a Monday (YYYY-MM-DD), got "${dateISO}"`);
  }
}

export interface LastWeekReviewSummary {
  weekStart: string;
  cycleId: string | null;
  state: 'reviewed' | 'draft' | 'due' | 'not_eligible';
  backlog: boolean;
}

/**
 * Twin-cycle-safe last-week review status matching `review-nudge.ts` rules
 * while resolving cycles through `pickMonthCycle`.
 */
export function resolveLastWeekReviewSummary(
  state: Readonly<AppState>,
  todayISO: string,
): LastWeekReviewSummary {
  const lastWeekStart = addDaysStr(weekStartOf(todayISO), -7);

  const cycleFor = (ws: string): OKRCycle | null => {
    const { month, year } = getExclusiveCycleForDate(parseDateKey(ws));
    return pickMonthCycle(state.cycles, month, year, state.objectives);
  };

  const isEligible = (ws: string, cyc: OKRCycle | null): boolean => {
    if (!cyc) return false;
    const objIds = new Set(state.objectives.filter((o) => o.cycleId === cyc.id).map((o) => o.id));
    return state.keyResults.some((kr) => objIds.has(kr.objectiveId) && toLocalDateKey(kr.createdAt) <= ws);
  };

  const cycle = cycleFor(lastWeekStart);
  const reviewState: WeekReviewState = weekReviewState(state.reviews, lastWeekStart);
  let status: LastWeekReviewSummary['state'];
  if (reviewState === 'reviewed') status = 'reviewed';
  else if (!isEligible(lastWeekStart, cycle)) status = 'not_eligible';
  else status = reviewState === 'draft' ? 'draft' : 'due';

  const prevWeek = addDaysStr(lastWeekStart, -7);
  const prevCycle = cycleFor(prevWeek);
  const backlog = status === 'due'
    && isEligible(prevWeek, prevCycle)
    && weekReviewState(state.reviews, prevWeek) !== 'reviewed';

  return {
    weekStart: lastWeekStart,
    cycleId: cycle?.id ?? null,
    state: status,
    backlog,
  };
}

export function buildPaceCtx(state: Readonly<AppState>) {
  return {
    tasks: [...state.tasks],
    history: [...state.history],
    habits: [...state.habits],
    reviews: [...state.reviews],
    focusDurationMinutes: state.settings.focusDuration,
  };
}

export function indexById<T extends { id: string }>(items: readonly T[]): Map<string, T> {
  return new Map(items.map((item) => [item.id, item]));
}

export function countScoredEntries(review: WeeklyReview, cycleKRs: readonly KeyResult[]): number {
  const krIds = new Set(cycleKRs.map((kr) => kr.id));
  return review.entries.filter((e) => krIds.has(e.keyResultId) && e.confidence !== 'not_set').length;
}

export function summarizeCycleHeader(cycle: OKRCycle | null) {
  if (!cycle) return null;
  return {
    id: cycle.id,
    name: capText(cycle.name, CAP_SHORT),
    displayName: capText(cycleDisplayName(cycle), CAP_SHORT),
    month: cycle.month,
    year: cycle.year,
  };
}

export function objectiveCycleLookup(objectives: readonly Objective[]) {
  return new Map(objectives.map((o) => [o.id, o]));
}
