// WebView-side handler for the authenticated local MCP loopback bridge (RFC 0006).
// Receives envelopes over a Tauri IPC Channel (`mcp_webview_ready`), executes reads
// or Rule-11 Automerge/localStorage mutations inside deadline bounds, notifies React
// views via `myokr-data-synced` (and `myokr-reviews-changed`), and replies via
// `mcp_read_response` / `mcp_write_response`.

import { Channel, invoke } from '@tauri-apps/api/core';
import {
  BridgeDeadlineError,
  BridgeDiskPersistError,
  getAutomergeDoc,
} from './automerge-storage';
import { getExclusiveCycleForDate } from './cycle-windows';
import {
  getLocalDateString,
  parseDateKey,
} from './date-utils';
import {
  CONFIDENCE_VALUES,
  HABIT_STATUS_VALUES,
  TASK_BUCKETS,
  type CompletionMode,
  type Confidence,
  type EisenhowerCategory,
  type HabitStatus,
  type ReviewPromptType,
  type TaskBucket,
} from './domain-types';
import {
  addHabit,
  deleteHabitInPlace,
  loadHabits,
  newHabit,
  setHabitTick,
  updateHabitInPlace,
} from './habit-storage';
import {
  WRITE_CAPS,
  WriteValidationError,
  assertBoundedString,
  assertFiniteRange,
  assertNotFutureCalendarDate,
  assertValidCalendarDate,
  isSyntheticMissingId,
  resolveEntityId,
} from './mcp-write-validation';
import { pickMonthCycle, resolveTodayCycle } from './month-cycle';
import { cycleDisplayName, generateId } from './okr-pure';
import {
  copyGoalsToMonth,
  createKeyResultInPlace,
  createObjectiveInPlace,
  deleteCycleInPlace,
  deleteKeyResultInPlace,
  deleteObjectiveInPlace,
  deleteReviewDraftInPlace,
  ensureCycleForMonth,
  loadCycles,
  loadKeyResults,
  loadObjectives,
  loadReviews,
  updateKeyResultInPlace,
  updateObjectiveInPlace,
  upsertReviewDraftInPlace,
} from './okr-storage';
import { addDaysStr, computeCyclePaceSnapshot, toLocalDateKey } from './pace';
import {
  assignTaskKeyResults,
  createTaskInPlace,
  deleteTaskInPlace,
  loadHistory,
  loadSettings,
  loadTasks,
  loadTimerState,
  updateTaskInPlace,
  type UpdateTaskPatch,
} from './pomodoro-storage';
import { weekStartOf } from './review-nudge';
import { commitmentForWeek, weekReviewState, type WeekReviewState } from './review-weeks';
import { clearTodayPlan, loadTodayPlan, saveTodayPlan } from './today-focus';
import {
  buildTodayList,
  getCompletedPomodorosToday,
  getDailyPomodoroBudget,
  getEffectiveTaskShare,
  getWhyReasons,
  remainingPomodoros,
  todaysSlice,
  type ScoredTask,
  type TodayPlan,
} from './today-focus-pure';

export interface BridgeEnvelope {
  requestId: string;
  deadlineEpochMs: number;
  kind: 'read' | 'write';
  op: string;
  params: unknown;
  idempotencyKey?: string | null;
  deleteEnabled: boolean;
}

export interface BridgeWebResult {
  requestId: string;
  ok: boolean;
  status?: number;
  data?: unknown;
  error?: string;
  code?: string;
}

const IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;
const IDEMPOTENCY_MAX_ENTRIES = 200;

const VALID_BUCKETS: readonly TaskBucket[] = TASK_BUCKETS;
const VALID_CATEGORIES: readonly EisenhowerCategory[] = ['do', 'decide', 'delegate', 'delete'];
const VALID_COMPLETION_MODES: readonly CompletionMode[] = [
  'manual',
  'focus_hours',
  'focus_pomodoros',
  'completed_tasks',
  'habit',
];
const VALID_CONFIDENCES: readonly Confidence[] = CONFIDENCE_VALUES;
const VALID_HABIT_STATUSES: readonly HabitStatus[] = HABIT_STATUS_VALUES;
const VALID_PROMPT_TYPES: readonly ReviewPromptType[] = ['at_risk', 'mover', 'one_change', 'free'];

const DELETE_OPS = new Set([
  'focus_delete_habit',
  'plan_delete_task',
  'plan_delete_cycle',
  'plan_delete_objective',
  'plan_delete_key_result',
  'analytics_delete_review_draft',
]);

const REVIEW_OPS = new Set([
  'analytics_save_review_draft',
  'analytics_delete_review_draft',
]);

type CachedIdempotencyEntry =
  | {
      state: 'in_flight';
      op: string;
      paramsSig: string;
      promise: Promise<unknown>;
    }
  | {
      state: 'settled';
      op: string;
      paramsSig: string;
      data: unknown;
      expiresAt: number;
    }
  | {
      state: 'persist_failed';
      op: string;
      paramsSig: string;
      error: string;
      expiresAt: number;
    };

const idempotencyCache = new Map<string, CachedIdempotencyEntry>();
let activeChannel: Channel<BridgeEnvelope> | null = null;
let registerPromise: Promise<void> | null = null;

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function asObj(params: unknown): Record<string, unknown> {
  if (params === undefined || params === null) return {};
  if (!isRecord(params)) {
    throw new WriteValidationError('Request params must be a JSON object.');
  }
  return params;
}

function assertEnum<T extends string>(value: unknown, fieldName: string, allowed: readonly T[]): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new WriteValidationError(`${fieldName} must be one of: ${allowed.join(', ')}.`);
  }
  return value as T;
}

function assertOptionalId(value: unknown, fieldName: string): string | undefined {
  if (value === undefined) return undefined;
  const s = assertBoundedString(value, fieldName, WRITE_CAPS.MAX_ID_CHARS);
  if (isSyntheticMissingId(s)) {
    throw new WriteValidationError(
      `Cannot use synthetic ID "${s}" for ${fieldName}.`,
      'SYNTHETIC_ID',
    );
  }
  return s;
}

function assertRequiredId(value: unknown, fieldName: string): string {
  const s = assertBoundedString(value, fieldName, WRITE_CAPS.MAX_ID_CHARS);
  if (isSyntheticMissingId(s)) {
    throw new WriteValidationError(
      `Cannot target synthetic ${fieldName} "${s}" (record lacks a persistent ID in Automerge).`,
      'SYNTHETIC_ID',
    );
  }
  return s;
}

function uniqueOrdered(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function capStr(value: string, maxLen: number): string {
  return value.length <= maxLen ? value : `${value.slice(0, maxLen - 1)}…`;
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJsonValue(item));
  }
  if (isRecord(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) {
        sorted[key] = canonicalizeJsonValue(value[key]);
      }
    }
    return sorted;
  }
  return value;
}

function computeParamsSignature(params: Record<string, unknown>): string {
  return JSON.stringify(canonicalizeJsonValue(params));
}

function purgeExpiredIdempotency(now: number): void {
  for (const [key, entry] of idempotencyCache.entries()) {
    if (entry.state !== 'in_flight' && entry.expiresAt <= now) {
      idempotencyCache.delete(key);
    }
  }
}

function storeTerminalIdempotency(
  key: string,
  entry: Extract<CachedIdempotencyEntry, { state: 'settled' | 'persist_failed' }>,
): void {
  idempotencyCache.delete(key);
  while (idempotencyCache.size >= IDEMPOTENCY_MAX_ENTRIES) {
    let evicted = false;
    for (const [candidateKey, candidate] of idempotencyCache.entries()) {
      if (candidate.state !== 'in_flight') {
        idempotencyCache.delete(candidateKey);
        evicted = true;
        break;
      }
    }
    if (!evicted) {
      const oldestKey = idempotencyCache.keys().next().value;
      if (oldestKey === undefined) break;
      idempotencyCache.delete(oldestKey);
    }
  }
  idempotencyCache.set(key, entry);
}

async function awaitPromiseBeforeDeadline<T>(promise: Promise<T>, deadlineEpochMs: number): Promise<T> {
  const remainingMs = deadlineEpochMs - Date.now();
  if (remainingMs <= 0) {
    throw new BridgeDeadlineError();
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new BridgeDeadlineError()), remainingMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function dispatchSyncEvents(op: string): void {
  if (typeof window === 'undefined') return;
  if (REVIEW_OPS.has(op)) {
    window.dispatchEvent(new CustomEvent('myokr-reviews-changed'));
  }
  window.dispatchEvent(new CustomEvent('myokr-data-synced'));
}

function httpStatusForValidationCode(code: string): number {
  switch (code) {
    case 'NOT_FOUND':
      return 404;
    case 'DELETE_DISABLED':
      return 403;
    case 'CONFLICT':
    case 'ALREADY_LINKED':
    case 'REVIEW_COMPLETED':
    case 'TASK_HAS_HISTORY':
    case 'CYCLE_NOT_EMPTY':
    case 'CYCLE_NOT_FUTURE':
    case 'CYCLE_HAS_REVIEWS':
    case 'CYCLE_ACTIVE_TODAY':
    case 'OBJECTIVE_HAS_KRS':
    case 'IDEMPOTENCY_CONFLICT':
      return 409;
    default:
      return 400;
  }
}

function errorToWebResult(requestId: string, err: unknown): BridgeWebResult {
  if (err instanceof BridgeDeadlineError) {
    return { requestId, ok: false, status: 504, error: err.message, code: 'TIMEOUT' };
  }
  if (err instanceof BridgeDiskPersistError) {
    return { requestId, ok: false, status: 500, error: err.message, code: 'DISK_PERSIST_FAILED' };
  }
  if (err instanceof WriteValidationError) {
    return {
      requestId,
      ok: false,
      status: httpStatusForValidationCode(err.code),
      error: err.message,
      code: err.code,
    };
  }
  const msg = err instanceof Error ? err.message : String(err);
  return { requestId, ok: false, status: 500, error: msg, code: 'INTERNAL_ERROR' };
}

function hasNonEmptyArrayField(obj: unknown, key: string): boolean {
  if (!isRecord(obj)) return false;
  const val = obj[key];
  return Array.isArray(val) && val.length > 0;
}

function isEmptySetPlanRequest(op: string, rawParams: Record<string, unknown>): boolean {
  if (op !== 'focus_update_day_plan') return false;
  const isSetPlan = rawParams.action === undefined || rawParams.action === 'set_plan';
  return isSetPlan && Array.isArray(rawParams.taskIds) && rawParams.taskIds.length === 0;
}

function requiresDeletePermission(op: string, rawParams: Record<string, unknown>): boolean {
  if (DELETE_OPS.has(op)) return true;
  if (op === 'plan_update_task') {
    return (
      hasNonEmptyArrayField(rawParams.todoOps, 'removeIds') ||
      hasNonEmptyArrayField(rawParams.commentOps, 'removeIds')
    );
  }
  if (op === 'focus_update_day_plan') {
    return rawParams.reset === true || rawParams.action === 'reset_auto' || isEmptySetPlanRequest(op, rawParams);
  }
  return false;
}

function checkDeleteAllowed(envelope: BridgeEnvelope, rawParams: Record<string, unknown>): void {
  const op = envelope.op;
  if (!requiresDeletePermission(op, rawParams)) return;
  if (envelope.deleteEnabled !== true) {
    throw new WriteValidationError(
      'AI delete operations are disabled in myOKR Settings (Allow AI to delete items is off).',
      'DELETE_DISABLED',
    );
  }
  if (isEmptySetPlanRequest(op, rawParams)) {
    throw new WriteValidationError(
      'set_plan does not accept an empty taskIds array. Use action="reset_auto" with confirm: true to clear the manual Day plan.',
    );
  }
  if (rawParams.confirm !== true) {
    throw new WriteValidationError('Delete operations require confirm: true.');
  }
}

async function handleLiveFocusRead(rawParams: Record<string, unknown>): Promise<unknown> {
  let todayISO = getLocalDateString();
  if (rawParams.today !== undefined) {
    todayISO = assertBoundedString(rawParams.today, 'today', 10);
    assertValidCalendarDate(todayISO, 'today');
  }
  const todayDate = parseDateKey(todayISO);

  await getAutomergeDoc();
  const [cycles, objectives, keyResults, tasks, history, reviews, habits, settings, timerState] = await Promise.all([
    loadCycles(),
    loadObjectives(),
    loadKeyResults(),
    loadTasks(),
    loadHistory(),
    loadReviews(),
    loadHabits(),
    loadSettings(),
    loadTimerState(),
  ]);

  const exists = cycles.length > 0 || objectives.length > 0 || tasks.length > 0 || habits.length > 0;
  const todayCycle = resolveTodayCycle(cycles, objectives, todayISO);
  const paceSnapshot = computeCyclePaceSnapshot(
    todayCycle,
    objectives,
    keyResults,
    {
      tasks,
      history,
      habits,
      reviews,
      focusDurationMinutes: settings.focusDuration,
    },
    todayISO,
  );

  const completedToday = getCompletedPomodorosToday(history, todayDate);
  const dailyBudget = getDailyPomodoroBudget(settings);
  const remainingBudget = Math.max(0, dailyBudget - completedToday);
  const shareCap = getEffectiveTaskShare(dailyBudget, completedToday);

  const storedPlan = loadTodayPlan();
  const activePlan = storedPlan && storedPlan.date === todayISO ? storedPlan : null;

  const { picked, overflowCount } = buildTodayList(
    tasks,
    keyResults,
    settings,
    activePlan,
    { completedToday, krPaceMap: paceSnapshot.krPaceMap, now: todayDate },
  );

  const krById = new Map(keyResults.map((kr) => [kr.id, kr]));
  const objById = new Map(objectives.map((o) => [o.id, o]));

  const mapScored = (task: ScoredTask) => {
    const kr = task.keyResultId ? krById.get(task.keyResultId) : undefined;
    const obj = kr ? objById.get(kr.objectiveId) : undefined;
    return {
      id: task.id,
      title: capStr(task.title, 200),
      category: task.category ?? null,
      bucket: task.bucket ?? 'backlog',
      dueDate: task.dueDate ?? null,
      estimatedPomodoros: task.estimatedPomodoros,
      completedPomodoros: task.completedPomodoros,
      remainingPomodoros: remainingPomodoros(task),
      todaysSlice: todaysSlice(task, shareCap),
      score: task._score.total,
      whyReasons: getWhyReasons(task._score),
      dueSummary: task._score.dueSummary,
      keyResultId: task.keyResultId ?? null,
      keyResultOrphan: Boolean(task.keyResultId && !kr),
      keyResultTitle: kr ? capStr(kr.title, 200) : null,
      objectiveTitle: obj ? capStr(obj.title, 200) : null,
      isActiveInTimer: timerState?.activeTaskId === task.id,
    };
  };

  const totalOpenTasks = tasks.filter((t) => !t.isCompleted).length;
  const excludedDeleteCount = tasks.filter((t) => !t.isCompleted && t.category === 'delete').length;
  const rawCommitment = commitmentForWeek(reviews, weekStartOf(todayISO));

  const cycleForWeek = (ws: string) => {
    const { month, year } = getExclusiveCycleForDate(parseDateKey(ws));
    return pickMonthCycle(cycles, month, year, objectives);
  };
  const isEligibleWeek = (ws: string, cyc: ReturnType<typeof cycleForWeek>): boolean => {
    if (!cyc) return false;
    const objIds = new Set(objectives.filter((o) => o.cycleId === cyc.id).map((o) => o.id));
    return keyResults.some((kr) => objIds.has(kr.objectiveId) && toLocalDateKey(kr.createdAt) <= ws);
  };

  const lastWeekStart = addDaysStr(weekStartOf(todayISO), -7);
  const lastWeekCycle = cycleForWeek(lastWeekStart);
  const lastWeekState: WeekReviewState = weekReviewState(reviews, lastWeekStart);
  let lastWeekStatus: 'reviewed' | 'draft' | 'due' | 'not_eligible';
  if (lastWeekState === 'reviewed') lastWeekStatus = 'reviewed';
  else if (!isEligibleWeek(lastWeekStart, lastWeekCycle)) lastWeekStatus = 'not_eligible';
  else lastWeekStatus = lastWeekState === 'draft' ? 'draft' : 'due';

  const prevWeekStart = addDaysStr(lastWeekStart, -7);
  const prevCycle = cycleForWeek(prevWeekStart);
  const lastWeekBacklog = lastWeekStatus === 'due'
    && isEligibleWeek(prevWeekStart, prevCycle)
    && weekReviewState(reviews, prevWeekStart) !== 'reviewed';

  const activeTaskObj = timerState?.activeTaskId
    ? tasks.find((t) => t.id === timerState.activeTaskId) ?? null
    : null;

  return {
    exists,
    source: 'live_bridge',
    today: todayISO,
    todayCycle: todayCycle
      ? {
          id: todayCycle.id,
          name: capStr(todayCycle.name, 120),
          displayName: capStr(cycleDisplayName(todayCycle), 120),
          month: todayCycle.month,
          year: todayCycle.year,
          markerPct: paceSnapshot.markerPct,
          rollupPct: paceSnapshot.rollupPct,
          closed: paceSnapshot.closed,
        }
      : null,
    dailyBudget,
    completedToday,
    remainingBudget,
    todayPlan: activePlan,
    activeTimer: timerState
      ? {
          sessionType: timerState.sessionType,
          isRunning: timerState.isRunning,
          timeLeftSeconds: timerState.timeLeft,
          activeTaskId: timerState.activeTaskId,
          activeTaskTitle: activeTaskObj ? capStr(activeTaskObj.title, 200) : null,
          completedPomos: timerState.completedPomos,
        }
      : null,
    nowTask: picked[0] ? mapScored(picked[0]) : null,
    upNext: picked.slice(1).map(mapScored),
    overflowCount,
    totalOpenTasks,
    excludedDeleteCount,
    oneChangeCommitment: rawCommitment ? capStr(rawCommitment, WRITE_CAPS.ONE_CHANGE_MAX) : null,
    lastWeekReviewStatus: {
      weekStart: lastWeekStart,
      cycleId: lastWeekCycle?.id ?? null,
      state: lastWeekStatus,
      backlog: lastWeekBacklog,
    },
  };
}

async function executeWriteOp(
  op: string,
  rawParams: Record<string, unknown>,
  deadlineEpochMs: number,
): Promise<unknown> {
  switch (op) {
    // ===== FOCUS WRITES =====
    case 'focus_update_day_plan': {
      const localToday = getLocalDateString();
      let todayISO = localToday;
      if (rawParams.today !== undefined) {
        todayISO = assertBoundedString(rawParams.today, 'today', 10);
        assertValidCalendarDate(todayISO, 'today');
      } else if (rawParams.date !== undefined) {
        todayISO = assertBoundedString(rawParams.date, 'date', 10);
        assertValidCalendarDate(todayISO, 'date');
      }
      if (todayISO !== localToday) {
        throw new WriteValidationError(
          `focus_update_day_plan only supports today's local date (${localToday}); received "${todayISO}".`,
        );
      }

      const rawAction = rawParams.action;
      if (rawParams.reset === true || rawAction === 'reset_auto') {
        clearTodayPlan();
        return await handleLiveFocusRead({ today: todayISO });
      }

      type DayPlanAction = 'set_plan' | 'pin_first' | 'add_tasks' | 'skip_tasks';
      const VALID_ACTIONS: readonly DayPlanAction[] = ['set_plan', 'pin_first', 'add_tasks', 'skip_tasks'];
      const action: DayPlanAction = rawAction !== undefined
        ? assertEnum(rawAction, 'action', VALID_ACTIONS)
        : 'set_plan';

      const respectRunningFocus = rawParams.respectRunningFocus !== false;
      const lockSelection = rawParams.lockSelection === true;

      await getAutomergeDoc();
      const [cycles, objectives, keyResults, tasks, history, reviews, settings, timerState] = await Promise.all([
        loadCycles(),
        loadObjectives(),
        loadKeyResults(),
        loadTasks(),
        loadHistory(),
        loadReviews(),
        loadSettings(),
        loadTimerState(),
      ]);

      const resolveIdList = (raw: unknown, field: string): string[] | undefined => {
        if (raw === undefined) return undefined;
        if (!Array.isArray(raw)) {
          throw new WriteValidationError(`${field} must be an array of task IDs.`);
        }
        if (raw.length > WRITE_CAPS.MAX_DAY_PLAN_IDS) {
          throw new WriteValidationError(`${field} exceeds max ${WRITE_CAPS.MAX_DAY_PLAN_IDS} entries.`);
        }
        const resolved: string[] = [];
        for (const item of raw) {
          const cid = assertRequiredId(item, `${field}[]`);
          const exact = resolveEntityId(tasks, cid, (t) => t.id, 'Task');
          if (!exact) {
            throw new WriteValidationError(`Task not found: ${cid}`, 'NOT_FOUND');
          }
          resolved.push(exact);
        }
        return uniqueOrdered(resolved);
      };

      const taskIds = resolveIdList(rawParams.taskIds, 'taskIds');
      const skippedIds = resolveIdList(rawParams.skippedIds, 'skippedIds');

      const todayDate = parseDateKey(todayISO);
      const todayCycle = resolveTodayCycle(cycles, objectives, todayISO);
      const paceSnapshot = computeCyclePaceSnapshot(
        todayCycle,
        objectives,
        keyResults,
        { tasks, history, habits: [], reviews, focusDurationMinutes: settings.focusDuration },
        todayISO,
      );
      const completedToday = getCompletedPomodorosToday(history, todayDate);

      const stored = loadTodayPlan();
      const basePlan: TodayPlan | null = stored && stored.date === todayISO ? stored : null;
      const currentView = buildTodayList(tasks, keyResults, settings, basePlan, {
        completedToday,
        krPaceMap: paceSnapshot.krPaceMap,
        now: todayDate,
      });

      const runningFocusId =
        timerState?.isRunning && timerState.sessionType === 'focus' && timerState.activeTaskId
          ? timerState.activeTaskId
          : null;

      let candidateTaskIds = basePlan ? [...basePlan.taskIds] : currentView.picked.map((t) => t.id);
      let candidateSkippedIds = [...(basePlan?.skippedIds ?? [])];

      const explicitlySkipped =
        action === 'skip_tasks' ? (skippedIds ?? taskIds ?? []) : action === 'set_plan' ? (skippedIds ?? []) : [];
      if (respectRunningFocus && runningFocusId && explicitlySkipped.includes(runningFocusId)) {
        throw new WriteValidationError(
          `Cannot skip active running focus task "${runningFocusId}" while respectRunningFocus is enabled.`,
          'CONFLICT',
        );
      }

      if (action === 'set_plan') {
        if (taskIds === undefined && skippedIds === undefined) {
          throw new WriteValidationError('set_plan requires taskIds and/or skippedIds.');
        }
        if (taskIds !== undefined && taskIds.length === 0) {
          throw new WriteValidationError(
            'set_plan does not accept an empty taskIds array. Use action="reset_auto" with confirm: true to clear the manual Day plan.',
          );
        }
        if (taskIds && skippedIds) {
          const skippedSet = new Set(skippedIds);
          const overlap = taskIds.find((id) => skippedSet.has(id));
          if (overlap) {
            throw new WriteValidationError(`Task "${overlap}" cannot appear in both taskIds and skippedIds.`);
          }
        }
        candidateTaskIds = taskIds ?? candidateTaskIds.filter((id) => !skippedIds?.includes(id));
        candidateSkippedIds = skippedIds ?? candidateSkippedIds.filter((id) => !candidateTaskIds.includes(id));
      } else if (action === 'pin_first') {
        if (!taskIds || taskIds.length === 0) {
          throw new WriteValidationError('pin_first requires non-empty taskIds.');
        }
        const pinnedSet = new Set(taskIds);
        const existingOrdered = currentView.picked.map((t) => t.id).filter((id) => !pinnedSet.has(id));
        candidateTaskIds = uniqueOrdered([...taskIds, ...existingOrdered]);
        candidateSkippedIds = candidateSkippedIds.filter((id) => !pinnedSet.has(id));
      } else if (action === 'add_tasks') {
        if (!taskIds || taskIds.length === 0) {
          throw new WriteValidationError('add_tasks requires non-empty taskIds.');
        }
        const addedSet = new Set(taskIds);
        candidateTaskIds = uniqueOrdered([...currentView.picked.map((t) => t.id), ...taskIds]);
        candidateSkippedIds = candidateSkippedIds.filter((id) => !addedSet.has(id));
      } else if (action === 'skip_tasks') {
        const toSkip = skippedIds ?? taskIds ?? [];
        if (toSkip.length === 0) {
          throw new WriteValidationError('skip_tasks requires non-empty taskIds or skippedIds.');
        }
        const skipSet = new Set(toSkip);
        candidateSkippedIds = uniqueOrdered([...candidateSkippedIds, ...toSkip]);
        candidateTaskIds = candidateTaskIds.filter((id) => !skipSet.has(id));
      }

      if (respectRunningFocus && runningFocusId) {
        const runningTask = tasks.find((t) => t.id === runningFocusId && !t.isCompleted && t.category !== 'delete');
        if (runningTask) {
          candidateSkippedIds = candidateSkippedIds.filter((id) => id !== runningFocusId);
          candidateTaskIds = uniqueOrdered([runningFocusId, ...candidateTaskIds]);
        }
      }

      const normalized = buildTodayList(
        tasks,
        keyResults,
        settings,
        { date: todayISO, taskIds: candidateTaskIds, skippedIds: candidateSkippedIds },
        { completedToday, krPaceMap: paceSnapshot.krPaceMap, now: todayDate },
      );

      let finalTaskIds = normalized.plan.taskIds;
      if (lockSelection) {
        const validSet = new Set(tasks.filter((t) => !t.isCompleted && t.category !== 'delete').map((t) => t.id));
        const skipSet = new Set(candidateSkippedIds);
        finalTaskIds = candidateTaskIds.filter((id) => validSet.has(id) && !skipSet.has(id)).slice(0, 5);
      }

      const nextPlan: TodayPlan = {
        date: todayISO,
        taskIds: finalTaskIds,
        skippedIds: candidateSkippedIds,
      };
      saveTodayPlan(nextPlan);
      return await handleLiveFocusRead({ today: todayISO });
    }

    case 'focus_create_habit': {
      const name = assertBoundedString(rawParams.name, 'name', WRITE_CAPS.HABIT_NAME_MAX);
      const id = assertOptionalId(rawParams.id, 'id') ?? generateId();
      const habit = newHabit({ id, name });
      await addHabit(habit, { refuseUsedId: true, deadlineEpochMs });
      const latest = (await loadHabits()).find((h) => h.id === habit.id) ?? habit;
      return { habit: latest };
    }

    case 'focus_update_habit': {
      const candidateId = assertRequiredId(rawParams.habitId, 'habitId');
      const name = rawParams.name !== undefined
        ? assertBoundedString(rawParams.name, 'name', WRITE_CAPS.HABIT_NAME_MAX)
        : undefined;
      const status = rawParams.status !== undefined
        ? assertEnum(rawParams.status, 'status', VALID_HABIT_STATUSES)
        : undefined;
      if (name === undefined && status === undefined) {
        throw new WriteValidationError('Provide at least one of name or status.');
      }

      await getAutomergeDoc();
      const habits = await loadHabits();
      const resolvedId = resolveEntityId(habits, candidateId, (h) => h.id, 'Habit');
      if (!resolvedId) {
        throw new WriteValidationError(`Habit not found: ${candidateId}`, 'NOT_FOUND');
      }
      const updated = await updateHabitInPlace(resolvedId, { name, status }, { deadlineEpochMs });
      if (!updated) {
        throw new WriteValidationError(`Habit not found: ${candidateId}`, 'NOT_FOUND');
      }
      return { habit: updated };
    }

    case 'focus_set_habit_tick': {
      const candidateId = assertRequiredId(rawParams.habitId, 'habitId');
      const dateISO = assertBoundedString(rawParams.date, 'date', 10);
      assertNotFutureCalendarDate(dateISO, getLocalDateString(), 'date');
      if (typeof rawParams.ticked !== 'boolean') {
        throw new WriteValidationError('ticked must be a boolean.');
      }

      await getAutomergeDoc();
      const habits = await loadHabits();
      const resolvedId = resolveEntityId(habits, candidateId, (h) => h.id, 'Habit');
      if (!resolvedId) {
        throw new WriteValidationError(`Habit not found: ${candidateId}`, 'NOT_FOUND');
      }
      const nextHabits = await setHabitTick(resolvedId, dateISO, rawParams.ticked, { deadlineEpochMs });
      const updated = nextHabits.find((h) => h.id === resolvedId) ?? null;
      return { habit: updated, date: dateISO, ticked: rawParams.ticked };
    }

    case 'focus_delete_habit': {
      const candidateId = assertRequiredId(rawParams.habitId, 'habitId');
      await getAutomergeDoc();
      const habits = await loadHabits();
      const resolvedId = resolveEntityId(habits, candidateId, (h) => h.id, 'Habit');
      if (!resolvedId) {
        throw new WriteValidationError(`Habit not found: ${candidateId}`, 'NOT_FOUND');
      }
      return await deleteHabitInPlace(resolvedId, { deadlineEpochMs });
    }

    // ===== PLAN WRITES =====
    case 'plan_create_task': {
      const title = assertBoundedString(rawParams.title, 'title', WRITE_CAPS.TITLE_MAX);
      const id = assertOptionalId(rawParams.id, 'id');
      const notes = rawParams.notes !== undefined
        ? assertBoundedString(rawParams.notes, 'notes', WRITE_CAPS.NOTES_MAX, { allowEmpty: true })
        : undefined;
      const bucket = rawParams.bucket !== undefined
        ? assertEnum(rawParams.bucket, 'bucket', VALID_BUCKETS)
        : undefined;
      const category = rawParams.category !== undefined
        ? assertEnum(rawParams.category, 'category', VALID_CATEGORIES)
        : undefined;
      let dueDate: string | undefined;
      if (rawParams.dueDate !== undefined) {
        dueDate = assertBoundedString(rawParams.dueDate, 'dueDate', 10);
        assertValidCalendarDate(dueDate, 'dueDate');
      }
      const estimatedPomodoros = rawParams.estimatedPomodoros !== undefined
        ? assertFiniteRange(
            rawParams.estimatedPomodoros,
            'estimatedPomodoros',
            WRITE_CAPS.ESTIMATE_MIN,
            WRITE_CAPS.ESTIMATE_MAX,
            { integer: true },
          )
        : undefined;
      const keyResultId = assertOptionalId(rawParams.keyResultId, 'keyResultId');

      let todos: Array<{ id?: string; text: string; completed?: boolean }> | undefined;
      if (rawParams.todos !== undefined) {
        if (!Array.isArray(rawParams.todos)) {
          throw new WriteValidationError('todos must be an array.');
        }
        if (rawParams.todos.length > WRITE_CAPS.MAX_TODOS_PER_OP) {
          throw new WriteValidationError(`todos exceeds max ${WRITE_CAPS.MAX_TODOS_PER_OP} items.`);
        }
        todos = rawParams.todos.map((item, idx) => {
          if (!isRecord(item)) {
            throw new WriteValidationError(`todos[${idx}] must be an object.`);
          }
          if (item.completed !== undefined && typeof item.completed !== 'boolean') {
            throw new WriteValidationError(`todos[${idx}].completed must be a boolean.`);
          }
          return {
            id: assertOptionalId(item.id, `todos[${idx}].id`),
            text: assertBoundedString(item.text, `todos[${idx}].text`, WRITE_CAPS.TODO_TEXT_MAX),
            completed: item.completed as boolean | undefined,
          };
        });
      }

      const task = await createTaskInPlace(
        { id, title, notes, bucket, category, dueDate, estimatedPomodoros, keyResultId, todos },
        { deadlineEpochMs },
      );
      return { task };
    }

    case 'plan_update_task': {
      const taskId = assertRequiredId(rawParams.taskId, 'taskId');
      const expectedUpdatedAt = rawParams.expectedUpdatedAt !== undefined
        ? assertBoundedString(rawParams.expectedUpdatedAt, 'expectedUpdatedAt', 64)
        : undefined;

      const patch: UpdateTaskPatch = {};
      let hasChange = false;

      if (rawParams.title !== undefined) {
        patch.title = assertBoundedString(rawParams.title, 'title', WRITE_CAPS.TITLE_MAX);
        hasChange = true;
      }
      if (rawParams.notes !== undefined) {
        patch.notes = assertBoundedString(rawParams.notes, 'notes', WRITE_CAPS.NOTES_MAX, { allowEmpty: true });
        patch.allowClearNotes = rawParams.allowClearNotes === true;
        hasChange = true;
      }
      if (rawParams.bucket !== undefined) {
        patch.bucket = assertEnum(rawParams.bucket, 'bucket', VALID_BUCKETS);
        hasChange = true;
      }
      if (rawParams.category !== undefined) {
        patch.category = rawParams.category === null
          ? null
          : assertEnum(rawParams.category, 'category', VALID_CATEGORIES);
        hasChange = true;
      }
      if (rawParams.dueDate !== undefined) {
        if (rawParams.dueDate === null || rawParams.dueDate === '') {
          patch.dueDate = null;
        } else {
          const d = assertBoundedString(rawParams.dueDate, 'dueDate', 10);
          assertValidCalendarDate(d, 'dueDate');
          patch.dueDate = d;
        }
        hasChange = true;
      }
      if (rawParams.estimatedPomodoros !== undefined) {
        patch.estimatedPomodoros = assertFiniteRange(
          rawParams.estimatedPomodoros,
          'estimatedPomodoros',
          WRITE_CAPS.ESTIMATE_MIN,
          WRITE_CAPS.ESTIMATE_MAX,
          { integer: true },
        );
        hasChange = true;
      }
      if (rawParams.keyResultId !== undefined) {
        if (rawParams.keyResultId === null || rawParams.keyResultId === '') {
          patch.keyResultId = null;
        } else {
          patch.keyResultId = assertRequiredId(rawParams.keyResultId, 'keyResultId');
        }
        hasChange = true;
      }
      if (rawParams.isCompleted !== undefined) {
        if (typeof rawParams.isCompleted !== 'boolean') {
          throw new WriteValidationError('isCompleted must be a boolean.');
        }
        patch.isCompleted = rawParams.isCompleted;
        hasChange = true;
      }

      if (rawParams.todoOps !== undefined) {
        if (!isRecord(rawParams.todoOps)) {
          throw new WriteValidationError('todoOps must be an object.');
        }
        const addRaw = rawParams.todoOps.add;
        const toggleRaw = rawParams.todoOps.toggleIds;
        const updRaw = rawParams.todoOps.update;
        const remRaw = rawParams.todoOps.removeIds;
        const totalOps =
          (Array.isArray(addRaw) ? addRaw.length : 0) +
          (Array.isArray(toggleRaw) ? toggleRaw.length : 0) +
          (Array.isArray(updRaw) ? updRaw.length : 0) +
          (Array.isArray(remRaw) ? remRaw.length : 0);
        if (totalOps > WRITE_CAPS.MAX_TODOS_PER_OP) {
          throw new WriteValidationError(`todoOps exceeds max ${WRITE_CAPS.MAX_TODOS_PER_OP} operations.`);
        }
        patch.todoOps = {};
        if (addRaw !== undefined) {
          if (!Array.isArray(addRaw)) throw new WriteValidationError('todoOps.add must be an array.');
          patch.todoOps.add = addRaw.map((item, i) => {
            if (!isRecord(item)) throw new WriteValidationError(`todoOps.add[${i}] must be an object.`);
            return {
              id: assertOptionalId(item.id, `todoOps.add[${i}].id`),
              text: assertBoundedString(item.text, `todoOps.add[${i}].text`, WRITE_CAPS.TODO_TEXT_MAX),
              completed: typeof item.completed === 'boolean' ? item.completed : undefined,
            };
          });
        }
        if (toggleRaw !== undefined) {
          if (!Array.isArray(toggleRaw)) throw new WriteValidationError('todoOps.toggleIds must be an array.');
          patch.todoOps.toggleIds = toggleRaw.map((id, i) => assertRequiredId(id, `todoOps.toggleIds[${i}]`));
        }
        if (updRaw !== undefined) {
          if (!Array.isArray(updRaw)) throw new WriteValidationError('todoOps.update must be an array.');
          patch.todoOps.update = updRaw.map((item, i) => {
            if (!isRecord(item)) throw new WriteValidationError(`todoOps.update[${i}] must be an object.`);
            return {
              id: assertRequiredId(item.id, `todoOps.update[${i}].id`),
              text: item.text !== undefined
                ? assertBoundedString(item.text, `todoOps.update[${i}].text`, WRITE_CAPS.TODO_TEXT_MAX)
                : undefined,
              completed: typeof item.completed === 'boolean' ? item.completed : undefined,
            };
          });
        }
        if (remRaw !== undefined) {
          if (!Array.isArray(remRaw)) throw new WriteValidationError('todoOps.removeIds must be an array.');
          patch.todoOps.removeIds = remRaw.map((id, i) => assertRequiredId(id, `todoOps.removeIds[${i}]`));
        }
        if (totalOps > 0) hasChange = true;
      }

      if (rawParams.commentOps !== undefined) {
        if (!isRecord(rawParams.commentOps)) {
          throw new WriteValidationError('commentOps must be an object.');
        }
        const addRaw = rawParams.commentOps.add;
        const updRaw = rawParams.commentOps.update;
        const remRaw = rawParams.commentOps.removeIds;
        const totalOps =
          (Array.isArray(addRaw) ? addRaw.length : 0) +
          (Array.isArray(updRaw) ? updRaw.length : 0) +
          (Array.isArray(remRaw) ? remRaw.length : 0);
        if (totalOps > WRITE_CAPS.MAX_COMMENTS_PER_OP) {
          throw new WriteValidationError(`commentOps exceeds max ${WRITE_CAPS.MAX_COMMENTS_PER_OP} operations.`);
        }
        patch.commentOps = {};
        if (addRaw !== undefined) {
          if (!Array.isArray(addRaw)) throw new WriteValidationError('commentOps.add must be an array.');
          patch.commentOps.add = addRaw.map((item, i) => {
            if (!isRecord(item)) throw new WriteValidationError(`commentOps.add[${i}] must be an object.`);
            return {
              id: assertOptionalId(item.id, `commentOps.add[${i}].id`),
              text: assertBoundedString(item.text, `commentOps.add[${i}].text`, WRITE_CAPS.COMMENT_TEXT_MAX),
            };
          });
        }
        if (updRaw !== undefined) {
          if (!Array.isArray(updRaw)) throw new WriteValidationError('commentOps.update must be an array.');
          patch.commentOps.update = updRaw.map((item, i) => {
            if (!isRecord(item)) throw new WriteValidationError(`commentOps.update[${i}] must be an object.`);
            return {
              id: assertRequiredId(item.id, `commentOps.update[${i}].id`),
              text: assertBoundedString(item.text, `commentOps.update[${i}].text`, WRITE_CAPS.COMMENT_TEXT_MAX),
            };
          });
        }
        if (remRaw !== undefined) {
          if (!Array.isArray(remRaw)) throw new WriteValidationError('commentOps.removeIds must be an array.');
          patch.commentOps.removeIds = remRaw.map((id, i) => assertRequiredId(id, `commentOps.removeIds[${i}]`));
        }
        if (totalOps > 0) hasChange = true;
      }

      if (!hasChange) {
        throw new WriteValidationError('Provide at least one field to update.');
      }

      const task = await updateTaskInPlace(taskId, patch, { expectedUpdatedAt, deadlineEpochMs });
      return { task };
    }

    case 'plan_delete_task': {
      const taskId = assertRequiredId(rawParams.taskId, 'taskId');
      return await deleteTaskInPlace(taskId, { refuseWithHistory: true, deadlineEpochMs });
    }

    case 'plan_create_cycle': {
      const month = assertFiniteRange(rawParams.month, 'month', 0, 11, { integer: true });
      const year = assertFiniteRange(rawParams.year, 'year', 2020, 2100, { integer: true });
      const id = assertOptionalId(rawParams.id, 'id');
      const res = await ensureCycleForMonth(month, year, { id, deadlineEpochMs });
      return { cycle: res.cycle, created: res.created };
    }

    case 'plan_clone_cycle': {
      const sourceCycleId = assertRequiredId(rawParams.sourceCycleId, 'sourceCycleId');
      const month = assertFiniteRange(rawParams.targetMonth, 'targetMonth', 0, 11, { integer: true });
      const year = assertFiniteRange(rawParams.targetYear, 'targetYear', 2020, 2100, { integer: true });
      const res = await copyGoalsToMonth(sourceCycleId, month, year, new Date().toISOString(), { deadlineEpochMs });
      if (res.status === 'source-missing') {
        throw new WriteValidationError(`Cycle not found: ${sourceCycleId}`, 'NOT_FOUND');
      }
      if (res.status === 'refused') {
        const msg = res.reason === 'has-goals'
          ? `Target month already has goals in cycle "${res.cycle?.id ?? `${month + 1}/${year}`}".`
          : `Source cycle "${sourceCycleId}" has no objectives to clone.`;
        throw new WriteValidationError(msg, 'CONFLICT');
      }
      return {
        status: res.status,
        cycle: res.cycle,
        cycleCreated: res.cycleCreated,
        copied: res.copied,
      };
    }

    case 'plan_delete_cycle': {
      const cycleId = assertRequiredId(rawParams.cycleId, 'cycleId');
      return await deleteCycleInPlace(cycleId, { enforceTodayCycleGuard: true, deadlineEpochMs });
    }

    case 'plan_create_objective': {
      const cycleId = assertRequiredId(rawParams.cycleId, 'cycleId');
      const title = assertBoundedString(rawParams.title, 'title', WRITE_CAPS.TITLE_MAX);
      const description = rawParams.description !== undefined
        ? assertBoundedString(rawParams.description, 'description', WRITE_CAPS.DESCRIPTION_MAX, { allowEmpty: true })
        : undefined;
      const reward = rawParams.reward !== undefined
        ? assertBoundedString(rawParams.reward, 'reward', WRITE_CAPS.REWARD_MAX, { allowEmpty: true })
        : undefined;
      const id = assertOptionalId(rawParams.id, 'id');
      const objective = await createObjectiveInPlace(
        { id, cycleId, title, description, reward },
        { deadlineEpochMs },
      );
      return { objective };
    }

    case 'plan_update_objective': {
      const objectiveId = assertRequiredId(rawParams.objectiveId, 'objectiveId');
      const patch: { title?: string; description?: string | null; reward?: string | null } = {};
      let hasChange = false;

      if (rawParams.title !== undefined) {
        patch.title = assertBoundedString(rawParams.title, 'title', WRITE_CAPS.TITLE_MAX);
        hasChange = true;
      }
      if (rawParams.description !== undefined) {
        patch.description = rawParams.description === null
          ? null
          : assertBoundedString(rawParams.description, 'description', WRITE_CAPS.DESCRIPTION_MAX, { allowEmpty: true });
        hasChange = true;
      }
      if (rawParams.reward !== undefined) {
        patch.reward = rawParams.reward === null
          ? null
          : assertBoundedString(rawParams.reward, 'reward', WRITE_CAPS.REWARD_MAX, { allowEmpty: true });
        hasChange = true;
      }
      if (!hasChange) {
        throw new WriteValidationError('Provide at least one of title, description, or reward.');
      }
      const objective = await updateObjectiveInPlace(objectiveId, patch, { deadlineEpochMs });
      return { objective };
    }

    case 'plan_delete_objective': {
      const objectiveId = assertRequiredId(rawParams.objectiveId, 'objectiveId');
      const cascadeKeyResults = rawParams.cascadeKeyResults === true;
      return await deleteObjectiveInPlace(objectiveId, {
        cascadeKeyResults,
        clearTaskLinks: true,
        deadlineEpochMs,
      });
    }

    case 'plan_create_key_result': {
      const objectiveId = assertRequiredId(rawParams.objectiveId, 'objectiveId');
      const title = assertBoundedString(rawParams.title, 'title', WRITE_CAPS.TITLE_MAX);
      const targetValue = assertFiniteRange(rawParams.targetValue, 'targetValue', 0.0001, WRITE_CAPS.MAX_KR_TARGET);
      const completionMode = rawParams.completionMode !== undefined
        ? assertEnum(rawParams.completionMode, 'completionMode', VALID_COMPLETION_MODES)
        : 'manual';
      const currentValue = rawParams.currentValue !== undefined
        ? assertFiniteRange(rawParams.currentValue, 'currentValue', 0, WRITE_CAPS.MAX_KR_TARGET)
        : undefined;
      const unit = rawParams.unit !== undefined
        ? assertBoundedString(rawParams.unit, 'unit', WRITE_CAPS.UNIT_MAX, { allowEmpty: true })
        : undefined;
      const habitId = assertOptionalId(rawParams.habitId, 'habitId');
      const confidence = rawParams.confidence !== undefined
        ? assertEnum(rawParams.confidence, 'confidence', VALID_CONFIDENCES)
        : undefined;
      const id = assertOptionalId(rawParams.id, 'id');

      const keyResult = await createKeyResultInPlace(
        { id, objectiveId, title, targetValue, currentValue, completionMode, unit, habitId, confidence },
        { deadlineEpochMs },
      );
      return { keyResult };
    }

    case 'plan_update_key_result': {
      const keyResultId = assertRequiredId(rawParams.keyResultId, 'keyResultId');
      const patch: {
        title?: string;
        targetValue?: number;
        currentValue?: number;
        completionMode?: CompletionMode;
        unit?: string;
        habitId?: string | null;
        confidence?: Confidence;
      } = {};
      let hasChange = false;

      if (rawParams.title !== undefined) {
        patch.title = assertBoundedString(rawParams.title, 'title', WRITE_CAPS.TITLE_MAX);
        hasChange = true;
      }
      if (rawParams.targetValue !== undefined) {
        patch.targetValue = assertFiniteRange(rawParams.targetValue, 'targetValue', 0.0001, WRITE_CAPS.MAX_KR_TARGET);
        hasChange = true;
      }
      if (rawParams.currentValue !== undefined) {
        patch.currentValue = assertFiniteRange(rawParams.currentValue, 'currentValue', 0, WRITE_CAPS.MAX_KR_TARGET);
        hasChange = true;
      }
      if (rawParams.completionMode !== undefined) {
        patch.completionMode = assertEnum(rawParams.completionMode, 'completionMode', VALID_COMPLETION_MODES);
        hasChange = true;
      }
      if (rawParams.unit !== undefined) {
        patch.unit = assertBoundedString(rawParams.unit, 'unit', WRITE_CAPS.UNIT_MAX, { allowEmpty: true });
        hasChange = true;
      }
      if (rawParams.habitId !== undefined) {
        patch.habitId = rawParams.habitId === null || rawParams.habitId === ''
          ? null
          : assertRequiredId(rawParams.habitId, 'habitId');
        hasChange = true;
      }
      if (rawParams.confidence !== undefined) {
        patch.confidence = assertEnum(rawParams.confidence, 'confidence', VALID_CONFIDENCES);
        hasChange = true;
      }
      if (!hasChange) {
        throw new WriteValidationError('Provide at least one field to update.');
      }

      const keyResult = await updateKeyResultInPlace(keyResultId, patch, { deadlineEpochMs });
      return { keyResult };
    }

    case 'plan_delete_key_result': {
      const keyResultId = assertRequiredId(rawParams.keyResultId, 'keyResultId');
      return await deleteKeyResultInPlace(keyResultId, { clearTaskLinks: true, deadlineEpochMs });
    }

    // ===== ANALYTICS WRITES =====
    case 'analytics_save_review_draft': {
      const weekStart = assertBoundedString(rawParams.weekStart, 'weekStart', 10);
      assertValidCalendarDate(weekStart, 'weekStart');
      const cycleId = assertOptionalId(rawParams.cycleId, 'cycleId');

      let entries: Array<{ keyResultId: string; currentValue?: number; confidence?: Confidence; note?: string | null }> | undefined;
      if (rawParams.entries !== undefined) {
        if (!Array.isArray(rawParams.entries)) {
          throw new WriteValidationError('entries must be an array.');
        }
        if (rawParams.entries.length > WRITE_CAPS.MAX_REVIEW_ENTRIES) {
          throw new WriteValidationError(`entries exceeds max ${WRITE_CAPS.MAX_REVIEW_ENTRIES}.`);
        }
        entries = rawParams.entries.map((item, i) => {
          if (!isRecord(item)) throw new WriteValidationError(`entries[${i}] must be an object.`);
          const out: { keyResultId: string; currentValue?: number; confidence?: Confidence; note?: string | null } = {
            keyResultId: assertRequiredId(item.keyResultId, `entries[${i}].keyResultId`),
          };
          if (item.currentValue !== undefined) {
            out.currentValue = assertFiniteRange(item.currentValue, `entries[${i}].currentValue`, 0, WRITE_CAPS.MAX_KR_TARGET);
          }
          if (item.confidence !== undefined) {
            out.confidence = assertEnum(item.confidence, `entries[${i}].confidence`, VALID_CONFIDENCES);
          }
          if (item.note !== undefined) {
            out.note = item.note === null
              ? null
              : assertBoundedString(item.note, `entries[${i}].note`, WRITE_CAPS.NOTES_MAX, { allowEmpty: true });
          }
          return out;
        });
      }

      let prompts: Array<{ id?: string; type: ReviewPromptType; keyResultId?: string; text?: string; answer: string }> | undefined;
      if (rawParams.prompts !== undefined) {
        if (!Array.isArray(rawParams.prompts)) {
          throw new WriteValidationError('prompts must be an array.');
        }
        if (rawParams.prompts.length > WRITE_CAPS.MAX_REVIEW_PROMPTS) {
          throw new WriteValidationError(`prompts exceeds max ${WRITE_CAPS.MAX_REVIEW_PROMPTS}.`);
        }
        prompts = rawParams.prompts.map((item, i) => {
          if (!isRecord(item)) throw new WriteValidationError(`prompts[${i}] must be an object.`);
          const type = assertEnum(item.type, `prompts[${i}].type`, VALID_PROMPT_TYPES);
          const maxAnswer = type === 'one_change' ? WRITE_CAPS.ONE_CHANGE_MAX : WRITE_CAPS.PROMPT_ANSWER_MAX;
          return {
            id: assertOptionalId(item.id, `prompts[${i}].id`),
            type,
            keyResultId: assertOptionalId(item.keyResultId, `prompts[${i}].keyResultId`),
            text: item.text !== undefined
              ? assertBoundedString(item.text, `prompts[${i}].text`, WRITE_CAPS.TITLE_MAX)
              : undefined,
            answer: assertBoundedString(item.answer, `prompts[${i}].answer`, maxAnswer, { allowEmpty: true }),
          };
        });
      }

      const review = await upsertReviewDraftInPlace(
        { weekStart, cycleId, entries, prompts },
        { deadlineEpochMs },
      );
      return { review };
    }

    case 'analytics_delete_review_draft': {
      const weekStart = assertBoundedString(rawParams.weekStart, 'weekStart', 10);
      assertValidCalendarDate(weekStart, 'weekStart');
      return await deleteReviewDraftInPlace(weekStart, { deadlineEpochMs });
    }

    case 'analytics_link_unlinked_tasks': {
      const cycleId = assertRequiredId(rawParams.cycleId, 'cycleId');
      const assignmentMap: Record<string, string> = {};
      if (isRecord(rawParams.assignments)) {
        const entries = Object.entries(rawParams.assignments);
        if (entries.length === 0) {
          throw new WriteValidationError('assignments must contain at least one task-to-KR entry.');
        }
        if (entries.length > WRITE_CAPS.MAX_LINK_ASSIGNMENTS) {
          throw new WriteValidationError(`assignments exceeds max ${WRITE_CAPS.MAX_LINK_ASSIGNMENTS} entries.`);
        }
        for (const [rawTaskId, rawKrId] of entries) {
          const tid = assertRequiredId(rawTaskId, 'assignments key (taskId)');
          const krId = assertRequiredId(rawKrId, `assignments[${tid}]`);
          assignmentMap[tid] = krId;
        }
      } else if (Array.isArray(rawParams.assignments)) {
        if (rawParams.assignments.length === 0) {
          throw new WriteValidationError('assignments must be non-empty.');
        }
        if (rawParams.assignments.length > WRITE_CAPS.MAX_LINK_ASSIGNMENTS) {
          throw new WriteValidationError(`assignments exceeds max ${WRITE_CAPS.MAX_LINK_ASSIGNMENTS} entries.`);
        }
        for (let i = 0; i < rawParams.assignments.length; i++) {
          const item = rawParams.assignments[i];
          if (!isRecord(item)) throw new WriteValidationError(`assignments[${i}] must be an object.`);
          const tid = assertRequiredId(item.taskId, `assignments[${i}].taskId`);
          const krId = assertRequiredId(item.keyResultId, `assignments[${i}].keyResultId`);
          if (assignmentMap[tid] !== undefined && assignmentMap[tid] !== krId) {
            throw new WriteValidationError(`Duplicate conflicting assignment for task "${tid}".`);
          }
          assignmentMap[tid] = krId;
        }
      } else {
        throw new WriteValidationError('assignments must be a Record<taskId, keyResultId> object.');
      }

      return await assignTaskKeyResults(
        assignmentMap,
        { onlyUnlinkedForCycleId: cycleId, strict: true, deadlineEpochMs },
      );
    }

    default:
      throw new WriteValidationError(`Unknown MCP write operation: ${op}`, 'UNKNOWN_OP');
  }
}

async function sendBridgeResult(kind: 'read' | 'write', response: BridgeWebResult): Promise<void> {
  const cmd = kind === 'read' ? 'mcp_read_response' : 'mcp_write_response';
  try {
    await invoke(cmd, { response });
  } catch (err) {
    console.warn(`[mcp-bridge] failed to send ${cmd}:`, err);
  }
}

/**
 * Executes a bridge envelope directly in the WebView without sending an IPC reply.
 * Shared by both the legacy loopback write bridge and the in-app Streamable HTTP MCP engine.
 */
export async function executeBridgeEnvelopeInMemory(envelope: BridgeEnvelope): Promise<BridgeWebResult> {
  const replyKind: 'read' | 'write' = envelope.kind === 'read' ? 'read' : 'write';
  let result: BridgeWebResult;

  try {
    if (Date.now() > envelope.deadlineEpochMs) {
      throw new BridgeDeadlineError();
    }

    const params = asObj(envelope.params);

    if (replyKind === 'read') {
      if (envelope.op !== 'focus_get_day_plan') {
        throw new WriteValidationError(`Unknown MCP read operation: ${envelope.op}`, 'UNKNOWN_OP');
      }
      const data = await handleLiveFocusRead(params);
      return { requestId: envelope.requestId, ok: true, status: 200, data };
    }

    checkDeleteAllowed(envelope, params);

    const idemKey = typeof envelope.idempotencyKey === 'string' && envelope.idempotencyKey.trim()
      ? envelope.idempotencyKey.trim()
      : null;
    const paramsSig = idemKey ? computeParamsSignature(params) : '';

    if (idemKey) {
      const now = Date.now();
      purgeExpiredIdempotency(now);
      const cached = idempotencyCache.get(idemKey);
      if (cached) {
        if (cached.op !== envelope.op) {
          throw new WriteValidationError(
            `Idempotency key "${idemKey}" was already used for "${cached.op}", cannot reuse for "${envelope.op}".`,
            'IDEMPOTENCY_CONFLICT',
          );
        }
        if (cached.paramsSig !== paramsSig) {
          throw new WriteValidationError(
            `Idempotency key "${idemKey}" was already used with different params for "${envelope.op}".`,
            'IDEMPOTENCY_CONFLICT',
          );
        }
        if (cached.state === 'settled') {
          // Refresh recency order on cache hit so actively retried keys aren't evicted.
          idempotencyCache.delete(idemKey);
          idempotencyCache.set(idemKey, cached);
          return { requestId: envelope.requestId, ok: true, status: 200, data: cached.data };
        }
        if (cached.state === 'persist_failed') {
          idempotencyCache.delete(idemKey);
          idempotencyCache.set(idemKey, cached);
          return {
            requestId: envelope.requestId,
            ok: false,
            status: 500,
            error: cached.error,
            code: 'DISK_PERSIST_FAILED',
          };
        }
        const inFlightData = await awaitPromiseBeforeDeadline(cached.promise, envelope.deadlineEpochMs);
        return { requestId: envelope.requestId, ok: true, status: 200, data: inFlightData };
      }
    }

    let data: unknown;
    if (idemKey) {
      const execPromise = executeWriteOp(envelope.op, params, envelope.deadlineEpochMs);
      idempotencyCache.set(idemKey, { state: 'in_flight', op: envelope.op, paramsSig, promise: execPromise });
      try {
        data = await execPromise;
        storeTerminalIdempotency(idemKey, {
          state: 'settled',
          op: envelope.op,
          paramsSig,
          data,
          expiresAt: Date.now() + IDEMPOTENCY_TTL_MS,
        });
      } catch (err) {
        const cur = idempotencyCache.get(idemKey);
        if (cur?.state === 'in_flight' && cur.promise === execPromise) {
          if (err instanceof BridgeDiskPersistError) {
            storeTerminalIdempotency(idemKey, {
              state: 'persist_failed',
              op: envelope.op,
              paramsSig,
              error: err.message,
              expiresAt: Date.now() + IDEMPOTENCY_TTL_MS,
            });
          } else {
            idempotencyCache.delete(idemKey);
          }
        }
        throw err;
      }
    } else {
      data = await executeWriteOp(envelope.op, params, envelope.deadlineEpochMs);
    }

    dispatchSyncEvents(envelope.op);
    result = { requestId: envelope.requestId, ok: true, status: 200, data };
  } catch (err) {
    if (err instanceof BridgeDiskPersistError) {
      // Mutation already succeeded in currentDoc in memory — notify listeners so UI doesn't diverge.
      dispatchSyncEvents(envelope.op);
    }
    result = errorToWebResult(envelope.requestId, err);
  }

  return result;
}

export async function dispatchBridgeEnvelope(envelope: BridgeEnvelope): Promise<BridgeWebResult> {
  const replyKind: 'read' | 'write' = envelope.kind === 'read' ? 'read' : 'write';
  const result = await executeBridgeEnvelopeInMemory(envelope);
  await sendBridgeResult(replyKind, result);
  return result;
}

/**
 * Registers the singleton IPC Channel with Rust (`mcp_webview_ready`).
 * Safe across React StrictMode double-mounts; re-registers cleanly when reset in tests.
 */
export async function ensureMcpBridgeHandler(): Promise<void> {
  if (registerPromise) return registerPromise;
  registerPromise = (async () => {
    const channel = new Channel<BridgeEnvelope>();
    channel.onmessage = (envelope) => {
      void dispatchBridgeEnvelope(envelope);
    };
    activeChannel = channel;
    try {
      await invoke('mcp_webview_ready', { channel });
    } catch (err) {
      registerPromise = null;
      activeChannel = null;
      console.warn('[mcp-bridge] mcp_webview_ready failed:', err);
    }
  })();
  return registerPromise;
}

export function resetMcpBridgeHandlerForTesting(): void {
  idempotencyCache.clear();
  activeChannel = null;
  registerPromise = null;
}

export function getActiveMcpBridgeChannelForTesting(): Channel<BridgeEnvelope> | null {
  return activeChannel;
}

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    resetMcpBridgeHandlerForTesting();
  });
}
