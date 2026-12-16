// Pure Automerge/JSON flattening and entity normalizers shared by desktop UI
// and the read-only MCP server. Zero Tauri, DOM, or crypto.randomUUID() calls.

import { parseIsoDateParts } from './date-utils';
import {
  AMBIENT_PRESETS,
  CONFIDENCE_VALUES,
  DEFAULT_SETTINGS,
  HABIT_STATUS_VALUES,
  TASK_BUCKETS,
  type AmbientPreset,
  type AppState,
  type CompletionMode,
  type Confidence,
  type DailyRecord,
  type EisenhowerCategory,
  type Habit,
  type HabitStatus,
  type KeyResult,
  type OKRCycle,
  type Objective,
  type PomodoroSettings,
  type PomodoroTask,
  type ReviewEntry,
  type ReviewPrompt,
  type ReviewPromptType,
  type SessionRecord,
  type SessionType,
  type TaskBucket,
  type TaskComment,
  type TodoItem,
  type WalkthroughState,
  type WeeklyReview,
} from './domain-types';

const IMMUTABLE_STRING_SYM = Symbol.for('_am_immutableString');
const COUNTER_SYM = Symbol.for('_am_counter');
const UINT_SYM = Symbol.for('_am_uint');
const INT_SYM = Symbol.for('_am_int');
const F64_SYM = Symbol.for('_am_f64');
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const EISENHOWER_CATEGORIES: readonly EisenhowerCategory[] = ['do', 'decide', 'delegate', 'delete'];
const VALID_SESSION_TYPES: readonly SessionType[] = ['focus', 'shortBreak', 'longBreak'];
const COMPLETION_MODE_VALUES: readonly CompletionMode[] = ['manual', 'focus_hours', 'focus_pomodoros', 'completed_tasks', 'habit'];
const REVIEW_PROMPT_TYPES: readonly ReviewPromptType[] = ['at_risk', 'mover', 'one_change', 'free'];
const WALKTHROUGH_STATES: readonly WalkthroughState[] = ['not_seen', 'seen', 'dismissed'];

export type EntityKind = 'cycle' | 'objective' | 'kr' | 'task' | 'habit' | 'review';

export type FallbackIdFn = (kind: EntityKind, index: number) => string;

export interface NormalizeOptions {
  fallbackId?: FallbackIdFn;
  nowIso?: string;
  maxIdChars?: number;
  maxTimestampChars?: number;
  /** Internal: skips redundant `toPlainValue` passes after `normalizeAppState` already flattened the tree. */
  _plain?: boolean;
}

const defaultFallbackId: FallbackIdFn = (kind, index) => `missing-${kind}-${index}`;

export interface PlainValueBudget {
  remainingBytes: number;
}

function consumeBudget(budget: PlainValueBudget | undefined, bytes: number): void {
  if (!budget) return;
  budget.remainingBytes -= bytes;
  if (budget.remainingBytes < 0) {
    throw new Error('Decoded Automerge document exceeds memory budget');
  }
}

/**
 * Safely convert an Automerge document/proxy (which may contain ImmutableString,
 * Counter, BigInt, Uint/Int/F64 proxies, Date, or Uint8Array) into plain JS objects
 * and primitives while preserving shared DAG nodes, breaking cycles, enforcing an
 * optional decoded-size budget, and stripping unsafe prototype keys, non-finite
 * numbers, and `undefined`.
 */
export function toPlainValue(
  raw: unknown,
  seen: WeakSet<object> = new WeakSet(),
  budget?: PlainValueBudget,
): unknown {
  if (raw === null || raw === undefined) return raw;
  const t = typeof raw;
  if (t === 'string') {
    consumeBudget(budget, (raw as string).length);
    return raw;
  }
  if (t === 'boolean') return raw;
  if (t === 'number') return Number.isFinite(raw) ? raw : undefined;
  if (t === 'bigint') {
    const asNum = Number(raw);
    return Number.isSafeInteger(asNum) ? asNum : raw.toString();
  }
  if (t !== 'object') return undefined;

  const obj = raw as Record<PropertyKey, unknown>;

  if (obj[IMMUTABLE_STRING_SYM] === true) {
    const val = obj.val;
    const str = typeof val === 'string' ? val : String(val ?? '');
    consumeBudget(budget, str.length);
    return str;
  }
  if (obj[COUNTER_SYM] === true) {
    const val = obj.value;
    return typeof val === 'number' && Number.isFinite(val) ? val : 0;
  }
  if (obj[UINT_SYM] === true || obj[INT_SYM] === true || obj[F64_SYM] === true) {
    const val = obj.value;
    if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
    if (typeof val === 'bigint') {
      const asNum = Number(val);
      return Number.isSafeInteger(asNum) ? asNum : val.toString();
    }
    return 0;
  }
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? '' : raw.toISOString();
  }
  if (Array.isArray(raw)) {
    if (seen.has(raw)) return [];
    seen.add(raw);
    consumeBudget(budget, raw.length);
    try {
      const outArr: unknown[] = [];
      for (let i = 0; i < raw.length; i++) {
        const val = toPlainValue(raw[i], seen, budget);
        if (val !== undefined) outArr.push(val);
      }
      return outArr;
    } finally {
      seen.delete(raw);
    }
  }
  if (ArrayBuffer.isView(raw)) {
    if (!(raw instanceof Uint8Array)) return undefined;
    consumeBudget(budget, raw.length);
    return Array.from(raw);
  }

  if (seen.has(obj)) return {};
  seen.add(obj);
  try {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj)) {
      if (UNSAFE_KEYS.has(key)) continue;
      consumeBudget(budget, key.length);
      const val = toPlainValue(obj[key], seen, budget);
      if (val !== undefined) {
        out[key] = val;
      }
    }
    return out;
  } finally {
    seen.delete(obj);
  }
}

function asPlainRecord(raw: unknown, opts?: NormalizeOptions): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (opts?._plain) return raw as Record<string, unknown>;
  const plain = toPlainValue(raw);
  if (!plain || typeof plain !== 'object' || Array.isArray(plain)) return null;
  return plain as Record<string, unknown>;
}

function finiteNumber(v: unknown, fallback: number, min?: number, max?: number): number;
function finiteNumber(v: unknown, fallback: undefined, min?: number, max?: number): number | undefined;
function finiteNumber(v: unknown, fallback: number | undefined, min = -Infinity, max = Infinity): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(Math.max(v, min), max) : fallback;
}

function nonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v : undefined;
}

function safeString(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function hashHex64(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

export function canonicalizeId(raw: string, opts?: NormalizeOptions): string {
  const maxLen = opts?.maxIdChars;
  if (!maxLen || raw.length <= maxLen) return raw;
  const keep = Math.max(8, Math.min(48, maxLen - 32));
  const end = keep > 0 && raw.charCodeAt(keep - 1) >= 0xd800 && raw.charCodeAt(keep - 1) <= 0xdbff
    ? keep - 1
    : keep;
  return `${raw.slice(0, end)}~${hashHex64(raw)}~${raw.length}`;
}

function canonicalOptionalId(raw: unknown, opts?: NormalizeOptions): string | undefined {
  const s = nonEmptyString(raw);
  return s !== undefined ? canonicalizeId(s, opts) : undefined;
}

function clampTimestamp(v: unknown, fallback = '', opts?: NormalizeOptions): string {
  const s = safeString(v, fallback);
  const maxLen = opts?.maxTimestampChars;
  if (!maxLen || s.length <= maxLen) return s;
  return s.slice(0, maxLen);
}

function resolveId(rawId: unknown, kind: EntityKind, index: number, opts?: NormalizeOptions): string {
  if (typeof rawId === 'string' && rawId.trim() !== '') return canonicalizeId(rawId, opts);
  const fn = opts?.fallbackId ?? defaultFallbackId;
  return fn(kind, index);
}

// ===== SETTINGS =====

function resolveAmbientPreset(rawPreset: unknown): AmbientPreset {
  return AMBIENT_PRESETS.includes(rawPreset as AmbientPreset)
    ? (rawPreset as AmbientPreset)
    : DEFAULT_SETTINGS.ambientPreset;
}

export function normalizeSettings(raw: unknown, opts?: NormalizeOptions): PomodoroSettings {
  const src = (asPlainRecord(raw, opts) ?? {}) as Partial<PomodoroSettings>;
  return {
    focusDuration: finiteNumber(src.focusDuration, DEFAULT_SETTINGS.focusDuration, 1, 120),
    shortBreakDuration: finiteNumber(src.shortBreakDuration, DEFAULT_SETTINGS.shortBreakDuration, 1, 60),
    longBreakDuration: finiteNumber(src.longBreakDuration, DEFAULT_SETTINGS.longBreakDuration, 1, 120),
    pomosBeforeLongBreak: finiteNumber(src.pomosBeforeLongBreak, DEFAULT_SETTINGS.pomosBeforeLongBreak, 1, 10),
    autoStartBreaks: typeof src.autoStartBreaks === 'boolean' ? src.autoStartBreaks : DEFAULT_SETTINGS.autoStartBreaks,
    autoStartFocus: typeof src.autoStartFocus === 'boolean' ? src.autoStartFocus : DEFAULT_SETTINGS.autoStartFocus,
    ambientPreset: resolveAmbientPreset(src.ambientPreset),
  };
}

// ===== TASKS =====

function normalizeTodoItem(raw: unknown, index: number, opts?: NormalizeOptions): TodoItem | null {
  const rec = asPlainRecord(raw, opts);
  if (!rec) return null;
  return {
    id: canonicalOptionalId(rec.id, opts) ?? `missing-todo-${index}`,
    text: safeString(rec.text, ''),
    completed: typeof rec.completed === 'boolean' ? rec.completed : false,
    createdAt: clampTimestamp(rec.createdAt, '', opts),
  };
}

function normalizeTaskComment(raw: unknown, index: number, opts?: NormalizeOptions): TaskComment | null {
  const rec = asPlainRecord(raw, opts);
  if (!rec) return null;
  return {
    id: canonicalOptionalId(rec.id, opts) ?? `missing-comment-${index}`,
    text: safeString(rec.text, ''),
    createdAt: clampTimestamp(rec.createdAt, '', opts),
  };
}

export function normalizeTask(t: unknown, opts?: NormalizeOptions & { index?: number }): PomodoroTask | null {
  const task = asPlainRecord(t, opts);
  if (!task) return null;
  const index = opts?.index ?? 0;
  const category = task.category;
  const bucket = task.bucket;
  const rawDue = nonEmptyString(task.dueDate)?.trim();
  const dueDate = rawDue && parseIsoDateParts(rawDue) ? rawDue : undefined;
  const normalized: PomodoroTask = {
    id: resolveId(task.id, 'task', index, opts),
    title: safeString(task.title, ''),
    estimatedPomodoros: finiteNumber(task.estimatedPomodoros, 0, 0),
    completedPomodoros: finiteNumber(task.completedPomodoros, 0, 0),
    isCompleted: typeof task.isCompleted === 'boolean' ? task.isCompleted : false,
    createdAt: clampTimestamp(task.createdAt, '', opts),
    category: EISENHOWER_CATEGORIES.includes(category as EisenhowerCategory) ? (category as EisenhowerCategory) : undefined,
    bucket: TASK_BUCKETS.includes(bucket as TaskBucket) ? (bucket as TaskBucket) : 'backlog',
    ...(dueDate !== undefined ? { dueDate } : {}),
    ...(Array.isArray(task.todos)
      ? { todos: task.todos.map((item, i) => normalizeTodoItem(item, i, opts)).filter((item): item is TodoItem => item !== null) }
      : {}),
    ...(Array.isArray(task.comments)
      ? { comments: task.comments.map((item, i) => normalizeTaskComment(item, i, opts)).filter((item): item is TaskComment => item !== null) }
      : {}),
  };
  if (typeof task.description === 'string') normalized.description = task.description;
  if (nonEmptyString(task.completedAt)) normalized.completedAt = clampTimestamp(task.completedAt, '', opts);
  if (nonEmptyString(task.updatedAt)) normalized.updatedAt = clampTimestamp(task.updatedAt, '', opts);
  const krId = canonicalOptionalId(task.keyResultId, opts);
  if (krId !== undefined) normalized.keyResultId = krId;
  return normalized;
}

// ===== HISTORY =====

function normalizeSession(s: unknown, opts?: NormalizeOptions): SessionRecord | null {
  const sess = asPlainRecord(s, opts);
  if (!sess) return null;
  const type = sess.type;
  const session: SessionRecord = {
    startedAt: clampTimestamp(sess.startedAt, '', opts),
    endedAt: clampTimestamp(sess.endedAt, '', opts),
    type: VALID_SESSION_TYPES.includes(type as SessionType) ? (type as SessionType) : 'focus',
    completed: typeof sess.completed === 'boolean' ? sess.completed : false,
  };
  const taskId = canonicalOptionalId(sess.taskId, opts);
  if (taskId !== undefined) session.taskId = taskId;
  return session;
}

export function normalizeDailyRecord(r: unknown, opts?: NormalizeOptions): DailyRecord | null {
  const rec = asPlainRecord(r, opts);
  if (!rec) return null;
  const validDate = typeof rec.date === 'string' && parseIsoDateParts(rec.date) !== null ? rec.date.trim() : '';
  return {
    date: validDate,
    completedPomodoros: finiteNumber(rec.completedPomodoros, 0, 0),
    totalFocusMinutes: finiteNumber(rec.totalFocusMinutes, 0, 0),
    tasksCompleted: finiteNumber(rec.tasksCompleted, 0, 0),
    sessions: Array.isArray(rec.sessions)
      ? rec.sessions.map((s) => normalizeSession(s, opts)).filter((s): s is SessionRecord => s !== null)
      : [],
  };
}

/**
 * Canonical duplicate-date aggregation for `DailyRecord[]`: drops records with
 * invalid calendar dates and sums numeric counters + sessions per YYYY-MM-DD date.
 */
export function aggregateHistoryByDate(history: readonly DailyRecord[]): DailyRecord[] {
  const byDate = new Map<string, DailyRecord>();
  for (const r of history) {
    if (parseIsoDateParts(r.date) === null) continue;
    const date = r.date.trim();
    const existing = byDate.get(date);
    if (!existing) {
      byDate.set(date, {
        date,
        completedPomodoros: r.completedPomodoros,
        totalFocusMinutes: r.totalFocusMinutes,
        tasksCompleted: r.tasksCompleted,
        sessions: [...r.sessions],
      });
    } else {
      existing.completedPomodoros += r.completedPomodoros;
      existing.totalFocusMinutes += r.totalFocusMinutes;
      existing.tasksCompleted += r.tasksCompleted;
      existing.sessions.push(...r.sessions);
    }
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

// ===== HABITS =====

export function normalizeHabit(h: unknown, opts?: NormalizeOptions & { index?: number }): Habit | null {
  const habit = asPlainRecord(h, opts);
  if (!habit) return null;
  const status = habit.status;
  const fallbackNow = opts?.nowIso ?? '';

  let ticks: string[] = [];
  if (Array.isArray(habit.ticks)) {
    const validTicks = habit.ticks.filter(
      (t): t is string => typeof t === 'string' && parseIsoDateParts(t) !== null && t.trim() === t,
    );
    ticks = Array.from(new Set(validTicks)).sort();
  }

  const id = typeof habit.id === 'string' && habit.id.trim() !== ''
    ? canonicalizeId(habit.id, opts)
    : (opts?.fallbackId ? opts.fallbackId('habit', opts.index ?? 0) : '');

  return {
    id,
    name: safeString(habit.name, ''),
    status: HABIT_STATUS_VALUES.includes(status as HabitStatus) ? (status as HabitStatus) : 'want_to_form',
    ticks,
    createdAt: clampTimestamp(habit.createdAt, fallbackNow, opts),
    updatedAt: clampTimestamp(habit.updatedAt, fallbackNow, opts),
  };
}

// ===== OKR ENTITIES =====

export function normalizeCycle(c: unknown, opts?: NormalizeOptions & { index?: number }): OKRCycle | null {
  const cy = asPlainRecord(c, opts);
  if (!cy) return null;
  const parsedRef = opts?.nowIso ? new Date(opts.nowIso) : null;
  const useUtcRef = parsedRef !== null && !Number.isNaN(parsedRef.getTime());
  const now = useUtcRef ? parsedRef : new Date();
  const rawMonth = cy.month;
  const rawYear = cy.year;
  const month = typeof rawMonth === 'number' && Number.isFinite(rawMonth)
    ? Math.min(11, Math.max(0, Math.floor(rawMonth)))
    : (useUtcRef ? now.getUTCMonth() : now.getMonth());
  const year = typeof rawYear === 'number' && Number.isFinite(rawYear)
    ? Math.min(2100, Math.max(1970, Math.floor(rawYear)))
    : (useUtcRef ? now.getUTCFullYear() : now.getFullYear());

  return {
    id: resolveId(cy.id, 'cycle', opts?.index ?? 0, opts),
    name: safeString(cy.name, 'Untitled Cycle'),
    month,
    year,
    isActive: Boolean(cy.isActive),
    createdAt: clampTimestamp(cy.createdAt, '', opts),
  };
}

export function normalizeObjective(o: unknown, opts?: NormalizeOptions & { index?: number }): Objective | null {
  const ob = asPlainRecord(o, opts);
  if (!ob) return null;
  const normalized: Objective = {
    id: resolveId(ob.id, 'objective', opts?.index ?? 0, opts),
    cycleId: canonicalizeId(safeString(ob.cycleId, ''), opts),
    title: safeString(ob.title, ''),
    order: finiteNumber(ob.order, 0),
    createdAt: clampTimestamp(ob.createdAt, '', opts),
  };
  if (typeof ob.description === 'string') normalized.description = ob.description;
  if (typeof ob.reward === 'string') normalized.reward = ob.reward;
  return normalized;
}

export function normalizeKeyResult(k: unknown, opts?: NormalizeOptions & { index?: number }): KeyResult | null {
  const kr = asPlainRecord(k, opts);
  if (!kr) return null;
  const confidence = kr.confidence;
  const mode = kr.completionMode;
  const normalized: KeyResult = {
    id: resolveId(kr.id, 'kr', opts?.index ?? 0, opts),
    objectiveId: canonicalizeId(safeString(kr.objectiveId, ''), opts),
    title: safeString(kr.title, ''),
    targetValue: finiteNumber(kr.targetValue, 0, 0),
    currentValue: finiteNumber(kr.currentValue, 0, 0),
    unit: safeString(kr.unit, ''),
    order: finiteNumber(kr.order, 0),
    confidence: CONFIDENCE_VALUES.includes(confidence as Confidence) ? (confidence as Confidence) : 'not_set',
    completionMode: COMPLETION_MODE_VALUES.includes(mode as CompletionMode) ? (mode as CompletionMode) : 'manual',
    createdAt: clampTimestamp(kr.createdAt, '', opts),
    updatedAt: clampTimestamp(kr.updatedAt, '', opts),
  };
  const habitId = canonicalOptionalId(kr.habitId, opts);
  if (habitId !== undefined) {
    normalized.habitId = habitId;
  }
  return normalized;
}

function normalizeReviewEntry(e: unknown, opts?: NormalizeOptions): ReviewEntry | null {
  const en = asPlainRecord(e, opts);
  if (!en) return null;
  const confidence = en.confidence;
  const entry: ReviewEntry = {
    keyResultId: canonicalizeId(safeString(en.keyResultId, ''), opts),
    previousValue: finiteNumber(en.previousValue, 0),
    currentValue: finiteNumber(en.currentValue, 0),
    confidence: CONFIDENCE_VALUES.includes(confidence as Confidence) ? (confidence as Confidence) : 'not_set',
  };
  if (typeof en.note === 'string') entry.note = en.note;
  return entry;
}

function normalizeReviewPrompt(p: unknown, opts?: NormalizeOptions): ReviewPrompt | null {
  const plainP = asPlainRecord(p, opts);
  if (!plainP) return null;
  const prompt: ReviewPrompt = {
    id: canonicalizeId(safeString(plainP.id, ''), opts),
    type: REVIEW_PROMPT_TYPES.includes(plainP.type as ReviewPromptType) ? (plainP.type as ReviewPromptType) : 'free',
    text: safeString(plainP.text, ''),
    answer: safeString(plainP.answer, ''),
  };
  const krId = canonicalOptionalId(plainP.keyResultId, opts);
  if (krId !== undefined) prompt.keyResultId = krId;
  return prompt;
}

export function normalizeReview(r: unknown, opts?: NormalizeOptions & { index?: number }): WeeklyReview | null {
  const rv = asPlainRecord(r, opts);
  if (!rv) return null;
  const ps = asPlainRecord(rv.pomodoroStats, opts) ?? {};
  const rawPbyKr = asPlainRecord(ps.pomodorosByKeyResult, opts) ?? {};
  const pbyKr: Record<string, number> = {};
  for (const [k, v] of Object.entries(rawPbyKr)) {
    if (UNSAFE_KEYS.has(k)) continue;
    pbyKr[canonicalizeId(k, opts)] = finiteNumber(v, 0, 0);
  }
  const weekStartDate = typeof rv.weekStartDate === 'string' && parseIsoDateParts(rv.weekStartDate) !== null
    ? rv.weekStartDate.trim()
    : '';
  const weekEndDate = typeof rv.weekEndDate === 'string' && parseIsoDateParts(rv.weekEndDate) !== null
    ? rv.weekEndDate.trim()
    : '';

  const normalized: WeeklyReview = {
    id: resolveId(rv.id, 'review', opts?.index ?? 0, opts),
    weekStartDate,
    weekEndDate,
    cycleId: canonicalizeId(safeString(rv.cycleId, ''), opts),
    entries: Array.isArray(rv.entries)
      ? rv.entries.map((e) => normalizeReviewEntry(e, opts)).filter((e): e is ReviewEntry => e !== null)
      : [],
    pomodoroStats: {
      totalPomodoros: finiteNumber(ps.totalPomodoros, 0, 0),
      totalFocusMinutes: finiteNumber(ps.totalFocusMinutes, 0, 0),
      tasksCompleted: finiteNumber(ps.tasksCompleted, 0, 0),
      pomodorosByKeyResult: pbyKr,
    },
  };
  if (nonEmptyString(rv.completedAt)) normalized.completedAt = clampTimestamp(rv.completedAt, '', opts);
  if (typeof rv.reflection === 'string') normalized.reflection = rv.reflection;
  if (Array.isArray(rv.prompts)) {
    normalized.prompts = rv.prompts
      .map((p) => normalizeReviewPrompt(p, opts))
      .filter((p): p is ReviewPrompt => p !== null);
  }
  return normalized;
}

export function normalizeWalkthroughState(raw: unknown, opts?: NormalizeOptions): WalkthroughState {
  const plain = opts?._plain ? raw : toPlainValue(raw);
  return WALKTHROUGH_STATES.includes(plain as WalkthroughState)
    ? (plain as WalkthroughState)
    : 'not_seen';
}

export function emptyAppState(): AppState {
  return {
    cycles: [],
    objectives: [],
    keyResults: [],
    reviews: [],
    walkthroughState: 'not_seen',
    settings: { ...DEFAULT_SETTINGS },
    tasks: [],
    history: [],
    timerState: null,
    habits: [],
  };
}

export function normalizeAppState(rawDoc: unknown, opts?: NormalizeOptions): AppState {
  const doc = asPlainRecord(rawDoc, opts);
  if (!doc) return emptyAppState();

  const plainOpts: NormalizeOptions = { ...opts, _plain: true };

  const mapList = <T>(raw: unknown, fn: (item: unknown, o?: NormalizeOptions & { index?: number }) => T | null): T[] => {
    if (!Array.isArray(raw)) return [];
    const out: T[] = [];
    for (let i = 0; i < raw.length; i++) {
      const normalized = fn(raw[i], { ...plainOpts, index: i });
      if (normalized !== null) out.push(normalized);
    }
    return out;
  };

  return {
    cycles: mapList(doc.cycles, normalizeCycle),
    objectives: mapList(doc.objectives, normalizeObjective),
    keyResults: mapList(doc.keyResults, normalizeKeyResult),
    reviews: mapList(doc.reviews, normalizeReview),
    walkthroughState: normalizeWalkthroughState(doc.walkthroughState, plainOpts),
    settings: normalizeSettings(doc.settings, plainOpts),
    tasks: mapList(doc.tasks, normalizeTask),
    history: aggregateHistoryByDate(
      Array.isArray(doc.history)
        ? doc.history.map((r) => normalizeDailyRecord(r, plainOpts)).filter((r): r is DailyRecord => r !== null)
        : [],
    ),
    timerState: null, // runtime timerState lives in device-local localStorage
    habits: mapList(doc.habits, normalizeHabit),
  };
}
