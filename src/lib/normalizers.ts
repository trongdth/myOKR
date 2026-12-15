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
  /** Internal: skips redundant `toPlainValue` passes after `normalizeAppState` already flattened the tree. */
  _plain?: boolean;
}

const defaultFallbackId: FallbackIdFn = (kind, index) => `missing-${kind}-${index}`;

/**
 * Safely convert an Automerge document/proxy (which may contain ImmutableString,
 * Counter, BigInt, Uint/Int/F64 proxies, Date, or Uint8Array) into plain JS objects
 * and primitives while preserving shared DAG nodes, breaking cycles, and stripping
 * unsafe prototype keys, non-finite numbers, and `undefined`.
 */
export function toPlainValue(raw: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (raw === null || raw === undefined) return raw;
  const t = typeof raw;
  if (t === 'string' || t === 'boolean') return raw;
  if (t === 'number') return Number.isFinite(raw) ? raw : undefined;
  if (t === 'bigint') {
    const asNum = Number(raw);
    return Number.isSafeInteger(asNum) ? asNum : raw.toString();
  }
  if (t !== 'object') return undefined;

  const obj = raw as Record<PropertyKey, unknown>;

  if (obj[IMMUTABLE_STRING_SYM] === true) {
    const val = obj.val;
    return typeof val === 'string' ? val : String(val ?? '');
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
    try {
      const outArr: unknown[] = [];
      for (let i = 0; i < raw.length; i++) {
        const val = toPlainValue(raw[i], seen);
        if (val !== undefined) outArr.push(val);
      }
      return outArr;
    } finally {
      seen.delete(raw);
    }
  }
  if (ArrayBuffer.isView(raw)) {
    return raw instanceof Uint8Array ? Array.from(raw) : undefined;
  }

  if (seen.has(obj)) return {};
  seen.add(obj);
  try {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj)) {
      if (UNSAFE_KEYS.has(key)) continue;
      const val = toPlainValue(obj[key], seen);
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

function resolveId(rawId: unknown, kind: EntityKind, index: number, opts?: NormalizeOptions): string {
  if (typeof rawId === 'string' && rawId.trim() !== '') return rawId;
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
    id: nonEmptyString(rec.id) ?? `missing-todo-${index}`,
    text: safeString(rec.text, ''),
    completed: typeof rec.completed === 'boolean' ? rec.completed : false,
    createdAt: safeString(rec.createdAt, ''),
  };
}

function normalizeTaskComment(raw: unknown, index: number, opts?: NormalizeOptions): TaskComment | null {
  const rec = asPlainRecord(raw, opts);
  if (!rec) return null;
  return {
    id: nonEmptyString(rec.id) ?? `missing-comment-${index}`,
    text: safeString(rec.text, ''),
    createdAt: safeString(rec.createdAt, ''),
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
    createdAt: safeString(task.createdAt, ''),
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
  if (nonEmptyString(task.completedAt)) normalized.completedAt = task.completedAt as string;
  if (nonEmptyString(task.updatedAt)) normalized.updatedAt = task.updatedAt as string;
  if (nonEmptyString(task.keyResultId)) normalized.keyResultId = task.keyResultId as string;
  return normalized;
}

// ===== HISTORY =====

function normalizeSession(s: unknown, opts?: NormalizeOptions): SessionRecord | null {
  const sess = asPlainRecord(s, opts);
  if (!sess) return null;
  const type = sess.type;
  const session: SessionRecord = {
    startedAt: safeString(sess.startedAt, ''),
    endedAt: safeString(sess.endedAt, ''),
    type: VALID_SESSION_TYPES.includes(type as SessionType) ? (type as SessionType) : 'focus',
    completed: typeof sess.completed === 'boolean' ? sess.completed : false,
  };
  if (nonEmptyString(sess.taskId)) session.taskId = sess.taskId as string;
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
    ? habit.id
    : (opts?.fallbackId ? opts.fallbackId('habit', opts.index ?? 0) : '');

  return {
    id,
    name: safeString(habit.name, ''),
    status: HABIT_STATUS_VALUES.includes(status as HabitStatus) ? (status as HabitStatus) : 'want_to_form',
    ticks,
    createdAt: safeString(habit.createdAt, fallbackNow),
    updatedAt: safeString(habit.updatedAt, fallbackNow),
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
    createdAt: safeString(cy.createdAt, ''),
  };
}

export function normalizeObjective(o: unknown, opts?: NormalizeOptions & { index?: number }): Objective | null {
  const ob = asPlainRecord(o, opts);
  if (!ob) return null;
  const normalized: Objective = {
    id: resolveId(ob.id, 'objective', opts?.index ?? 0, opts),
    cycleId: safeString(ob.cycleId, ''),
    title: safeString(ob.title, ''),
    order: finiteNumber(ob.order, 0),
    createdAt: safeString(ob.createdAt, ''),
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
    objectiveId: safeString(kr.objectiveId, ''),
    title: safeString(kr.title, ''),
    targetValue: finiteNumber(kr.targetValue, 0, 0),
    currentValue: finiteNumber(kr.currentValue, 0, 0),
    unit: safeString(kr.unit, ''),
    order: finiteNumber(kr.order, 0),
    confidence: CONFIDENCE_VALUES.includes(confidence as Confidence) ? (confidence as Confidence) : 'not_set',
    completionMode: COMPLETION_MODE_VALUES.includes(mode as CompletionMode) ? (mode as CompletionMode) : 'manual',
    createdAt: safeString(kr.createdAt, ''),
    updatedAt: safeString(kr.updatedAt, ''),
  };
  if (nonEmptyString(kr.habitId)) {
    normalized.habitId = kr.habitId as string;
  }
  return normalized;
}

function normalizeReviewEntry(e: unknown, opts?: NormalizeOptions): ReviewEntry | null {
  const en = asPlainRecord(e, opts);
  if (!en) return null;
  const confidence = en.confidence;
  const entry: ReviewEntry = {
    keyResultId: safeString(en.keyResultId, ''),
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
    id: safeString(plainP.id, ''),
    type: REVIEW_PROMPT_TYPES.includes(plainP.type as ReviewPromptType) ? (plainP.type as ReviewPromptType) : 'free',
    text: safeString(plainP.text, ''),
    answer: safeString(plainP.answer, ''),
  };
  if (nonEmptyString(plainP.keyResultId)) prompt.keyResultId = plainP.keyResultId as string;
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
    pbyKr[k] = finiteNumber(v, 0, 0);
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
    cycleId: safeString(rv.cycleId, ''),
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
  if (nonEmptyString(rv.completedAt)) normalized.completedAt = rv.completedAt as string;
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
    history: Array.isArray(doc.history)
      ? doc.history.map((r) => normalizeDailyRecord(r, plainOpts)).filter((r): r is DailyRecord => r !== null)
      : [],
    timerState: null, // runtime timerState lives in device-local localStorage
    habits: mapList(doc.habits, normalizeHabit),
  };
}
