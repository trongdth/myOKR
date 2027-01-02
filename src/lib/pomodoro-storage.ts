// Pomodoro storage helpers — Automerge persistence + Tauri notifications/audio

import {
  getAutomergeDoc,
  plainId,
  plainStr,
  sanitizeForAutomerge,
  updateAutomergeDoc,
  updateAutomergeDocWithDeadline,
} from './automerge-storage';
import { WRITE_CAPS, WriteValidationError, assertIdIsFree, resolveEntityId } from './mcp-write-validation';
import { isDerivedId, storeShownIds, withShownIds } from './legacy-ids';
import {
  AMBIENT_PRESETS,
  DEFAULT_SETTINGS,
  EISENHOWER_META,
  EISENHOWER_PRIORITY_ORDER,
  TASK_BUCKETS,
  type AmbientPreset,
  type DailyRecord,
  type EisenhowerCategory,
  type PomodoroSettings,
  type PomodoroTask,
  type SessionRecord,
  type SessionType,
  type TaskBucket,
  type TaskComment,
  type TimerState,
  type TodoItem,
} from './domain-types';
import {
  getDaysUntilDue,
  getLocalDateString,
  parseIsoDateParts,
  todayKey,
  type IsoDateParts,
} from './date-utils';
import {
  aggregateHistoryByDate,
  normalizeDailyRecord as normalizeDailyRecordCore,
  normalizeSettings as normalizeSettingsCore,
  normalizeTask as normalizeTaskCore,
} from './normalizers';
import {
  applyPomodoroCompletion,
  buildKrCycleMap,
  computeFocusStreak,
  computeTaskImportance,
  computeWeekTaskPomos,
  displayedPomoCount,
  generateId,
  getTodayRecord,
  isTaskInCycle,
  reorderTodoItems,
  resolveSessionEndedAt,
  stampUpdatedAt,
  upsertTodayRecord,
  type TaskImportanceOptions,
} from './okr-pure';

export {
  AMBIENT_PRESETS,
  DEFAULT_SETTINGS,
  EISENHOWER_META,
  EISENHOWER_PRIORITY_ORDER,
  TASK_BUCKETS,
  applyPomodoroCompletion,
  buildKrCycleMap,
  computeFocusStreak,
  computeTaskImportance,
  computeWeekTaskPomos,
  displayedPomoCount,
  generateId,
  getDaysUntilDue,
  getLocalDateString,
  getTodayRecord,
  isTaskInCycle,
  parseIsoDateParts,
  reorderTodoItems,
  resolveSessionEndedAt,
  stampUpdatedAt,
  todayKey,
  upsertTodayRecord,
  type AmbientPreset,
  type DailyRecord,
  type EisenhowerCategory,
  type IsoDateParts,
  type PomodoroSettings,
  type PomodoroTask,
  type SessionRecord,
  type SessionType,
  type TaskBucket,
  type TaskComment,
  type TaskImportanceOptions,
  type TimerState,
  type TodoItem,
};

export function normalizeSettings(raw: unknown): PomodoroSettings {
  return normalizeSettingsCore(raw);
}

export function normalizeTask(t: unknown, index = 0): PomodoroTask | null {
  return normalizeTaskCore(t, { index });
}

export function normalizeDailyRecord(r: unknown): DailyRecord | null {
  return normalizeDailyRecordCore(r);
}

// A task, subtask or comment with no usable id (none, a placeholder, or one
// another record has) is shown under the id the mobile app would give it
// (`legacy-ids.ts`). Every write to tasks stores those ids first.

/** The task list as the screen shows it. */
function shownTasks(list: readonly unknown[]): PomodoroTask[] {
  return withShownIds(list).map((t, i) => normalizeTask(t, i)).filter((t): t is PomodoroTask => t !== null);
}

/**
 * Safely complete a pomodoro for a single active task in the Automerge document.
 */
export async function completePomodoroForTask(taskId: string, now: string): Promise<PomodoroTask[]> {
  let updatedTasks: PomodoroTask[] = [];
  await updateAutomergeDoc('Complete pomodoro for task', (d, before) => {
    if (!Array.isArray(d.tasks)) {
      d.tasks = [];
    }
    storeShownIds(d.tasks, before.tasks);
    const idx = d.tasks.findIndex((t) => plainId(t) === taskId);
    if (idx !== -1) {
      const normalized = normalizeTask(d.tasks[idx], idx);
      if (normalized) {
        d.tasks[idx] = sanitizeForAutomerge(applyPomodoroCompletion(normalized, now));
      }
    }
    updatedTasks = d.tasks.map((t, i) => normalizeTask(t, i)).filter((t): t is PomodoroTask => t !== null);
  });
  return updatedTasks;
}

/**
 * Record a completed session into today's DailyRecord, mutating IN-PLACE.
 */
export async function recordSessionInHistory(session: SessionRecord, focusMinutes: number): Promise<DailyRecord[]> {
  await updateAutomergeDoc('Record session', (d) => {
    if (!Array.isArray(d.history)) d.history = [];
    const key = todayKey();
    let idx = d.history.findIndex((r: unknown) => r != null && typeof r === 'object' && (r as DailyRecord).date === key);
    if (idx === -1) {
      d.history.push(sanitizeForAutomerge({
        date: key, completedPomodoros: 0, totalFocusMinutes: 0, tasksCompleted: 0, sessions: [] as SessionRecord[],
      }));
      idx = d.history.length - 1;
    }
    const rec = d.history[idx] as DailyRecord;
    if (!rec) return;
    if (!Array.isArray(rec.sessions)) rec.sessions = [];
    rec.sessions.push(sanitizeForAutomerge(session));
    if (session.type === 'focus') {
      rec.completedPomodoros = (typeof rec.completedPomodoros === 'number' ? rec.completedPomodoros : 0) + 1;
      rec.totalFocusMinutes = (typeof rec.totalFocusMinutes === 'number' ? rec.totalFocusMinutes : 0) + focusMinutes;
    }
  });
  return loadHistory();
}

function notifyDataChanged() {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('myokr-data-synced'));
  }
}

export async function loadSettings(): Promise<PomodoroSettings> {
  try {
    const doc = await getAutomergeDoc();
    return JSON.parse(JSON.stringify(normalizeSettings(doc.settings)));
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export async function saveSettings(settings: PomodoroSettings): Promise<void> {
  await updateAutomergeDoc('Update settings', (d) => {
    d.settings = sanitizeForAutomerge(settings);
  });
  notifyDataChanged();
}

export async function loadTasks(): Promise<PomodoroTask[]> {
  try {
    const doc = await getAutomergeDoc();
    const tasks = Array.isArray(doc.tasks) ? shownTasks(doc.tasks) : [];
    return JSON.parse(JSON.stringify(tasks));
  } catch {
    return [];
  }
}

export async function saveTasks(tasks: PomodoroTask[]): Promise<void> {
  await updateAutomergeDoc('Update tasks', (d) => {
    d.tasks = sanitizeForAutomerge(withShownIds(tasks) as PomodoroTask[]);
  });
  notifyDataChanged();
}

export interface AssignKeyResultsResult {
  updatedTaskIds: string[];
  skippedTaskIds: Array<{ taskId: string; reason: string }>;
}

export async function assignTaskKeyResults(
  assignments: Record<string, string>,
  opts: {
    onlyUnlinkedForCycleId?: string;
    strict?: boolean;
    nowIso?: string;
    deadlineEpochMs?: number;
  } = {},
): Promise<AssignKeyResultsResult> {
  const result: AssignKeyResultsResult = { updatedTaskIds: [], skippedTaskIds: [] };
  const nowIso = opts.nowIso ?? new Date().toISOString();

  await updateAutomergeDocWithDeadline('Assign tasks to key results', (d, before) => {
    storeShownIds(d.tasks, before.tasks);
    const tasks = Array.isArray(d.tasks) ? d.tasks : [];
    const cycles = Array.isArray(d.cycles) ? d.cycles : [];
    const keyResults = Array.isArray(d.keyResults) ? d.keyResults : [];
    const objectives = Array.isArray(d.objectives) ? d.objectives : [];

    const cycleKrIds = new Set<string>();
    if (opts.onlyUnlinkedForCycleId) {
      const resolvedCycleId = resolveEntityId(cycles, opts.onlyUnlinkedForCycleId, plainId, 'Cycle');
      if (!resolvedCycleId) {
        throw new WriteValidationError(`Cycle not found: ${opts.onlyUnlinkedForCycleId}`, 'NOT_FOUND');
      }
      const objIds = new Set(
        objectives.filter((o) => plainStr((o as { cycleId?: unknown })?.cycleId) === resolvedCycleId).map((o) => plainId(o)),
      );
      for (const kr of keyResults) {
        if (objIds.has(plainStr((kr as { objectiveId?: unknown })?.objectiveId))) {
          const kid = plainId(kr);
          if (kid) cycleKrIds.add(kid);
        }
      }
    }

    for (const [rawTaskId, rawKrId] of Object.entries(assignments)) {
      const resolvedTaskId = resolveEntityId(tasks, rawTaskId, plainId, 'Task');
      if (!resolvedTaskId) {
        if (opts.strict) {
          throw new WriteValidationError(`Task not found: ${rawTaskId}`, 'NOT_FOUND');
        }
        result.skippedTaskIds.push({ taskId: rawTaskId, reason: 'Task not found' });
        continue;
      }

      const task = tasks.find((t) => plainId(t) === resolvedTaskId) as Record<string, unknown> | undefined;
      if (!task) continue;

      let resolvedKrId = '';
      if (rawKrId && rawKrId.trim() !== '') {
        const foundKr = resolveEntityId(keyResults, rawKrId, plainId, 'Key result');
        if (!foundKr) {
          if (opts.strict) {
            throw new WriteValidationError(`Key result not found: ${rawKrId}`, 'NOT_FOUND');
          }
          if (opts.onlyUnlinkedForCycleId) {
            result.skippedTaskIds.push({ taskId: resolvedTaskId, reason: `Key result not found: ${rawKrId}` });
            continue;
          }
          // Preserve direct legacy assignment when caller doesn't pass strict/cycle validation
          resolvedKrId = rawKrId.trim();
        } else {
          if (opts.onlyUnlinkedForCycleId && !cycleKrIds.has(foundKr)) {
            throw new WriteValidationError(
              `Target key result "${foundKr}" does not belong to cycle "${opts.onlyUnlinkedForCycleId}".`,
              'CYCLE_MISMATCH',
            );
          }
          resolvedKrId = foundKr;
        }
      }

      const currentKrId = plainStr(task.keyResultId);
      if (opts.onlyUnlinkedForCycleId && currentKrId && cycleKrIds.has(currentKrId) && currentKrId !== resolvedKrId) {
        if (opts.strict) {
          throw new WriteValidationError(
            `Task "${resolvedTaskId}" is already linked to a key result in cycle "${opts.onlyUnlinkedForCycleId}".`,
            'ALREADY_LINKED',
          );
        }
        result.skippedTaskIds.push({ taskId: resolvedTaskId, reason: 'Already linked to a key result in this cycle' });
        continue;
      }

      if (resolvedKrId) {
        task.keyResultId = resolvedKrId;
      } else {
        delete task.keyResultId;
      }
      task.updatedAt = nowIso;
      result.updatedTaskIds.push(resolvedTaskId);
    }
  }, opts.deadlineEpochMs);

  notifyDataChanged();
  return result;
}

export async function appendTask(
  task: PomodoroTask,
  opts: { deadlineEpochMs?: number } = {},
): Promise<PomodoroTask[]> {
  let updatedTasks: PomodoroTask[] = [];
  await updateAutomergeDocWithDeadline('Append task', (d, before) => {
    if (!Array.isArray(d.tasks)) d.tasks = [];
    storeShownIds(d.tasks, before.tasks);
    if (!d.tasks.some((t) => plainId(t) === task.id)) {
      d.tasks.push(sanitizeForAutomerge(task));
    }
    updatedTasks = d.tasks.map((t, i) => normalizeTask(t, i)).filter((t): t is PomodoroTask => t !== null);
  }, opts.deadlineEpochMs);
  return updatedTasks;
}

/**
 * Rule-11 UI diff applicator: updates/adds/removes only the tasks changed vs `prevTasks`
 * inside `updateAutomergeDoc`, preserving concurrent writes from the MCP bridge or Dropbox sync.
 */
export async function applyTasksDiffInPlace(
  prevTasks: readonly PomodoroTask[],
  nextTasks: readonly PomodoroTask[],
): Promise<void> {
  const prevById = new Map(prevTasks.map((t) => [t.id, t]));
  const nextById = new Map(nextTasks.map((t) => [t.id, t]));

  const deletedIds: string[] = [];
  for (const prev of prevTasks) {
    if (!nextById.has(prev.id)) deletedIds.push(prev.id);
  }
  const addedTasks: PomodoroTask[] = [];
  const changedTasks: PomodoroTask[] = [];
  for (const next of nextTasks) {
    const prev = prevById.get(next.id);
    if (!prev) addedTasks.push(next);
    else if (prev !== next) changedTasks.push(next);
  }

  if (deletedIds.length === 0 && addedTasks.length === 0 && changedTasks.length === 0) {
    return;
  }

  await updateAutomergeDoc('Update tasks in place', (d, before) => {
    if (!Array.isArray(d.tasks)) d.tasks = [];
    // Positions in the list as it is before anything below changes it.
    const ids = storeShownIds(d.tasks, before.tasks);
    const locate = (shown: PomodoroTask) => {
      const index = ids.indexOf(shown.id);
      // Such a record, gone, was changed or removed elsewhere. Appending it would
      // leave two copies of one task.
      if (index === -1 && isDerivedId(shown.id)) {
        throw new WriteValidationError(`"${shown.title}" was changed elsewhere. Reload and try again.`, 'NOT_FOUND');
      }
      return index;
    };
    const edits = changedTasks.map((next) => ({ next, index: locate(next) }));
    const removals = deletedIds.map((id) => locate(prevById.get(id)!)).filter((index) => index !== -1);

    for (const { next, index } of edits) {
      const clean = sanitizeForAutomerge(next);
      if (index !== -1) d.tasks[index] = clean;
      else d.tasks.push(clean);
    }
    for (const index of removals.sort((a, b) => b - a)) d.tasks.splice(index, 1);
    for (const added of addedTasks) {
      if (!d.tasks.some((t) => plainId(t) === added.id)) {
        d.tasks.push(sanitizeForAutomerge(added));
      }
    }
  });
  notifyDataChanged();
}

export interface CreateTaskInput {
  id?: string;
  title: string;
  notes?: string;
  bucket?: TaskBucket;
  category?: EisenhowerCategory;
  dueDate?: string;
  estimatedPomodoros?: number;
  keyResultId?: string;
  todos?: Array<{ id?: string; text: string; completed?: boolean }>;
}

export async function createTaskInPlace(
  input: CreateTaskInput,
  opts: { nowIso?: string; deadlineEpochMs?: number } = {},
): Promise<PomodoroTask> {
  const nowIso = opts.nowIso ?? new Date().toISOString();
  const taskId = input.id?.trim() || generateId();
  let created: PomodoroTask | null = null;

  await updateAutomergeDocWithDeadline('Create task', (d, before) => {
    if (!Array.isArray(d.tasks)) d.tasks = [];
    storeShownIds(d.tasks, before.tasks);
    assertIdIsFree(d.tasks, taskId, plainId, 'Task');

    let resolvedKrId: string | undefined;
    if (input.keyResultId !== undefined) {
      const keyResults = Array.isArray(d.keyResults) ? d.keyResults : [];
      const foundKr = resolveEntityId(keyResults, input.keyResultId, plainId, 'Key result');
      if (!foundKr) {
        throw new WriteValidationError(`Key result not found: ${input.keyResultId}`, 'NOT_FOUND');
      }
      resolvedKrId = foundKr;
    }

    const todos: TodoItem[] = [];
    for (const td of input.todos ?? []) {
      const todoId = td.id?.trim() || generateId();
      assertIdIsFree(todos, todoId, plainId, 'Todo');
      todos.push({ id: todoId, text: td.text, completed: Boolean(td.completed), createdAt: nowIso });
    }

    const task: PomodoroTask = {
      id: taskId,
      title: input.title,
      ...(input.notes !== undefined ? { description: input.notes } : {}),
      ...(todos.length > 0 ? { todos } : {}),
      estimatedPomodoros: input.estimatedPomodoros ?? 1,
      completedPomodoros: 0,
      isCompleted: false,
      createdAt: nowIso,
      updatedAt: nowIso,
      ...(input.category !== undefined ? { category: input.category } : { category: 'decide' }),
      bucket: input.bucket ?? 'backlog',
      ...(input.dueDate !== undefined ? { dueDate: input.dueDate } : {}),
      ...(resolvedKrId !== undefined ? { keyResultId: resolvedKrId } : {}),
    };

    d.tasks.push(sanitizeForAutomerge(task));
    created = JSON.parse(JSON.stringify(task));
  }, opts.deadlineEpochMs);

  return created!;
}

export interface TaskTodoOps {
  add?: Array<{ id?: string; text: string; completed?: boolean }>;
  toggleIds?: string[];
  update?: Array<{ id: string; text?: string; completed?: boolean }>;
  removeIds?: string[];
}

export interface TaskCommentOps {
  add?: Array<{ id?: string; text: string }>;
  update?: Array<{ id: string; text: string }>;
  removeIds?: string[];
}

export interface UpdateTaskPatch {
  title?: string;
  notes?: string;
  allowClearNotes?: boolean;
  bucket?: TaskBucket;
  category?: EisenhowerCategory | null;
  dueDate?: string | null;
  estimatedPomodoros?: number;
  keyResultId?: string | null;
  isCompleted?: boolean;
  todoOps?: TaskTodoOps;
  commentOps?: TaskCommentOps;
}

export async function updateTaskInPlace(
  taskId: string,
  patch: UpdateTaskPatch,
  opts: { expectedUpdatedAt?: string; nowIso?: string; deadlineEpochMs?: number } = {},
): Promise<PomodoroTask> {
  const nowIso = opts.nowIso ?? new Date().toISOString();
  let updatedOut: PomodoroTask | null = null;

  await updateAutomergeDocWithDeadline('Update task', (d, before) => {
    if (!Array.isArray(d.tasks)) {
      throw new WriteValidationError(`Task not found: ${taskId}`, 'NOT_FOUND');
    }
    storeShownIds(d.tasks, before.tasks);
    const resolvedId = resolveEntityId(d.tasks, taskId, plainId, 'Task');
    if (!resolvedId) {
      throw new WriteValidationError(`Task not found: ${taskId}`, 'NOT_FOUND');
    }
    const idx = d.tasks.findIndex((t) => plainId(t) === resolvedId);
    const raw = d.tasks[idx] as unknown as Record<string, unknown>;

    if (opts.expectedUpdatedAt !== undefined) {
      const currentUpdatedAt = plainStr(raw.updatedAt);
      if (currentUpdatedAt !== opts.expectedUpdatedAt) {
        throw new WriteValidationError(
          `Task "${resolvedId}" was modified concurrently: its updatedAt is not "${opts.expectedUpdatedAt}". Read it again before changing it.`,
          'CONFLICT',
        );
      }
    }

    if (patch.notes !== undefined) {
      const existingDesc = plainStr(raw.description);
      if (patch.notes === '' && existingDesc !== '' && !patch.allowClearNotes) {
        throw new WriteValidationError(
          'Clearing non-empty Notes requires allowClearNotes: true.',
          'CLEAR_NOTES_GUARD',
        );
      }
      if (patch.notes === '') {
        delete raw.description;
      } else {
        raw.description = patch.notes;
      }
    }

    if (patch.title !== undefined) raw.title = patch.title;
    if (patch.bucket !== undefined) raw.bucket = patch.bucket;
    if (patch.category === null) delete raw.category;
    else if (patch.category !== undefined) raw.category = patch.category;

    if (patch.dueDate === null) delete raw.dueDate;
    else if (patch.dueDate !== undefined) raw.dueDate = patch.dueDate;

    if (patch.estimatedPomodoros !== undefined) {
      raw.estimatedPomodoros = patch.estimatedPomodoros;
    }

    if (patch.keyResultId === null || patch.keyResultId === '') {
      delete raw.keyResultId;
    } else if (patch.keyResultId !== undefined) {
      const keyResults = Array.isArray(d.keyResults) ? d.keyResults : [];
      const resolvedKr = resolveEntityId(keyResults, patch.keyResultId, plainId, 'Key result');
      if (!resolvedKr) {
        throw new WriteValidationError(`Key result not found: ${patch.keyResultId}`, 'NOT_FOUND');
      }
      raw.keyResultId = resolvedKr;
    }

    if (patch.isCompleted !== undefined) {
      raw.isCompleted = patch.isCompleted;
      if (patch.isCompleted) {
        if (!plainStr(raw.completedAt)) raw.completedAt = nowIso;
      } else {
        delete raw.completedAt;
      }
    }

    if (patch.todoOps) {
      if (!Array.isArray(raw.todos)) raw.todos = [];
      const todos = raw.todos as Array<Record<string, unknown>>;

      if (patch.todoOps.removeIds?.length) {
        const removeSet = new Set(patch.todoOps.removeIds);
        for (let i = todos.length - 1; i >= 0; i--) {
          const canonical = plainId(todos[i]);
          if (!canonical) continue;
          const matched = removeSet.has(canonical) || patch.todoOps.removeIds.some(
            (r) => r.includes('~') && resolveEntityId([todos[i]], r, plainId, 'Todo') === canonical,
          );
          if (matched) {
            todos.splice(i, 1);
          }
        }
      }

      if (patch.todoOps.toggleIds?.length) {
        for (const reqId of patch.todoOps.toggleIds) {
          const resolvedTodoId = resolveEntityId(todos, reqId, plainId, 'Todo');
          if (!resolvedTodoId) {
            throw new WriteValidationError(`Todo not found: ${reqId}`, 'NOT_FOUND');
          }
          const td = todos.find((item) => plainId(item) === resolvedTodoId);
          if (td) td.completed = !Boolean(td.completed);
        }
      }

      if (patch.todoOps.update?.length) {
        for (const upd of patch.todoOps.update) {
          const resolvedTodoId = resolveEntityId(todos, upd.id, plainId, 'Todo');
          if (!resolvedTodoId) {
            throw new WriteValidationError(`Todo not found: ${upd.id}`, 'NOT_FOUND');
          }
          const td = todos.find((item) => plainId(item) === resolvedTodoId);
          if (td) {
            if (upd.text !== undefined) td.text = upd.text;
            if (upd.completed !== undefined) td.completed = upd.completed;
          }
        }
      }

      if (patch.todoOps.add?.length) {
        for (const item of patch.todoOps.add) {
          const todoId = item.id?.trim() || generateId();
          assertIdIsFree(todos, todoId, plainId, 'Todo');
          todos.push(sanitizeForAutomerge({
            id: todoId,
            text: item.text,
            completed: Boolean(item.completed),
            createdAt: nowIso,
          }));
        }
      }
    }

    if (patch.commentOps) {
      if (!Array.isArray(raw.comments)) raw.comments = [];
      const comments = raw.comments as Array<Record<string, unknown>>;

      if (patch.commentOps.removeIds?.length) {
        for (const reqId of patch.commentOps.removeIds) {
          const resolvedCommentId = resolveEntityId(comments, reqId, plainId, 'Comment');
          if (!resolvedCommentId) continue;
          const cIdx = comments.findIndex((c) => plainId(c) === resolvedCommentId);
          if (cIdx !== -1) comments.splice(cIdx, 1);
        }
      }

      if (patch.commentOps.update?.length) {
        for (const upd of patch.commentOps.update) {
          const resolvedCommentId = resolveEntityId(comments, upd.id, plainId, 'Comment');
          if (!resolvedCommentId) {
            throw new WriteValidationError(`Comment not found: ${upd.id}`, 'NOT_FOUND');
          }
          const cm = comments.find((item) => plainId(item) === resolvedCommentId);
          if (cm) cm.text = upd.text;
        }
      }

      if (patch.commentOps.add?.length) {
        for (const item of patch.commentOps.add) {
          const cmId = item.id?.trim() || generateId();
          assertIdIsFree(comments, cmId, plainId, 'Comment');
          comments.push(sanitizeForAutomerge({
            id: cmId,
            text: item.text,
            createdAt: nowIso,
          }));
        }
      }
    }

    raw.updatedAt = nowIso;
    const normalized = normalizeTask(raw, idx);
    updatedOut = normalized ? JSON.parse(JSON.stringify(normalized)) : null;
  }, opts.deadlineEpochMs);

  return updatedOut!;
}

export async function deleteTaskInPlace(
  taskId: string,
  opts: { refuseWithHistory?: boolean; deadlineEpochMs?: number } = {},
): Promise<{ deleted: boolean; taskId: string }> {
  let deletedId = '';
  const refuseWithHistory = opts.refuseWithHistory !== false;

  await updateAutomergeDocWithDeadline('Delete task', (d, before) => {
    if (!Array.isArray(d.tasks)) {
      throw new WriteValidationError(`Task not found: ${taskId}`, 'NOT_FOUND');
    }
    storeShownIds(d.tasks, before.tasks);
    const resolvedId = resolveEntityId(d.tasks, taskId, plainId, 'Task');
    if (!resolvedId) {
      throw new WriteValidationError(`Task not found: ${taskId}`, 'NOT_FOUND');
    }
    const idx = d.tasks.findIndex((t) => plainId(t) === resolvedId);
    const norm = normalizeTask(d.tasks[idx], idx);

    if (refuseWithHistory) {
      const completedPomos = norm?.completedPomodoros ?? 0;
      const hasSessionInHistory = Array.isArray(d.history) && d.history.some((day) => {
        if (!day || typeof day !== 'object' || !Array.isArray((day as DailyRecord).sessions)) return false;
        return (day as DailyRecord).sessions.some((s) => plainStr((s as unknown as { taskId?: unknown })?.taskId) === resolvedId);
      });
      if (completedPomos > 0 || hasSessionInHistory) {
        throw new WriteValidationError(
          `Cannot delete task "${resolvedId}" because it has logged Pomodoro focus history. Complete or unlink it instead so derived KR progress and past weekly reviews stay intact.`,
          'TASK_HAS_HISTORY',
        );
      }
    }

    d.tasks.splice(idx, 1);
    deletedId = resolvedId;
  }, opts.deadlineEpochMs);

  return { deleted: true, taskId: deletedId };
}

export async function toggleTasksCompletionInPlace(
  taskIds: readonly string[],
  completed: boolean,
  nowIso: string = new Date().toISOString(),
): Promise<void> {
  if (taskIds.length === 0) return;
  const idSet = new Set(taskIds);
  await updateAutomergeDoc(completed ? 'Complete tasks' : 'Reopen tasks', (d, before) => {
    if (!Array.isArray(d.tasks)) return;
    storeShownIds(d.tasks, before.tasks);
    for (const raw of d.tasks) {
      const id = plainId(raw);
      if (!id || !idSet.has(id)) continue;
      const task = raw as unknown as Record<string, unknown>;
      task.isCompleted = completed;
      if (completed) {
        task.completedAt = nowIso;
      } else {
        delete task.completedAt;
      }
      task.updatedAt = nowIso;
    }
  });
  notifyDataChanged();
}

export { WRITE_CAPS };

export async function loadHistory(): Promise<DailyRecord[]> {
  try {
    const doc = await getAutomergeDoc();
    const raw = Array.isArray(doc.history)
      ? doc.history.map(normalizeDailyRecord).filter((r): r is DailyRecord => r !== null)
      : [];
    return JSON.parse(JSON.stringify(aggregateHistoryByDate(raw)));
  } catch {
    return [];
  }
}

export async function saveHistory(h: DailyRecord[]): Promise<void> {
  await updateAutomergeDoc('Update history', (d) => {
    d.history = sanitizeForAutomerge(h);
  });
  notifyDataChanged();
}

// ===== TIMER STATE =====
const TIMER_STATE_KEY = 'myokr_timer_state';
const VALID_SESSION_TYPES: readonly SessionType[] = ['focus', 'shortBreak', 'longBreak'];

function finiteTimerNum(v: unknown, fallback: number, min = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(v, min) : fallback;
}

function normalizeTimerState(raw: unknown): TimerState | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Record<string, unknown>;
  const session = s.sessionType as unknown;
  return {
    sessionType: VALID_SESSION_TYPES.includes(session as SessionType) ? (session as SessionType) : 'focus',
    timeLeft: finiteTimerNum(s.timeLeft, 0, 0),
    isRunning: typeof s.isRunning === 'boolean' ? s.isRunning : false,
    lastUpdated: typeof s.lastUpdated === 'string' ? s.lastUpdated : new Date().toISOString(),
    activeTaskId: typeof s.activeTaskId === 'string' ? s.activeTaskId : null,
    completedPomos: finiteTimerNum(s.completedPomos, 0, 0),
    sessionStartedAt: typeof s.sessionStartedAt === 'string' ? s.sessionStartedAt : null,
  };
}

export async function loadTimerState(): Promise<TimerState | null> {
  try {
    const val = localStorage.getItem(TIMER_STATE_KEY);
    return val ? normalizeTimerState(JSON.parse(val)) : null;
  } catch {
    return null;
  }
}

export async function saveTimerState(state: TimerState): Promise<void> {
  try {
    localStorage.setItem(TIMER_STATE_KEY, JSON.stringify(state));
  } catch (e) {
    console.error('Failed to save timer state to localStorage', e);
  }
}

export async function clearTimerState(): Promise<void> {
  try {
    localStorage.removeItem(TIMER_STATE_KEY);
  } catch (e) {
    console.error('Failed to clear timer state in localStorage', e);
  }
}

// ===== AUDIO =====
export function playCompletionSound(): void {
  try {
    const ctx = new (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext)();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.frequency.value = 800;
    osc.type = 'sine';
    gain.gain.setValueAtTime(0.3, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.5);
    osc.start(ctx.currentTime);
    osc.stop(ctx.currentTime + 0.5);
    const osc2 = ctx.createOscillator();
    const gain2 = ctx.createGain();
    osc2.connect(gain2);
    gain2.connect(ctx.destination);
    osc2.frequency.value = 1000;
    osc2.type = 'sine';
    gain2.gain.setValueAtTime(0.3, ctx.currentTime + 0.3);
    gain2.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.8);
    osc2.start(ctx.currentTime + 0.3);
    osc2.stop(ctx.currentTime + 0.8);
  } catch { /* no audio support */ }
}

// ===== NOTIFICATIONS (Tauri native) =====
export async function sendNotification(title: string, body: string): Promise<void> {
  try {
    const { sendNotification: tauriNotify, isPermissionGranted, requestPermission } = await import('@tauri-apps/plugin-notification');
    let permitted = await isPermissionGranted();
    if (!permitted) {
      const result = await requestPermission();
      permitted = result === 'granted';
    }
    if (permitted) {
      tauriNotify({ title, body });
    }
  } catch {
    try {
      if ('Notification' in window && Notification.permission === 'granted') {
        new Notification(title, { body });
      }
    } catch { /* not supported */ }
  }
}

export async function requestNotificationPermission(): Promise<void> {
  try {
    const { isPermissionGranted, requestPermission } = await import('@tauri-apps/plugin-notification');
    const permitted = await isPermissionGranted();
    if (!permitted) {
      await requestPermission();
    }
  } catch {
    try {
      if ('Notification' in window && Notification.permission === 'default') {
        Notification.requestPermission();
      }
    } catch { /* not supported */ }
  }
}
