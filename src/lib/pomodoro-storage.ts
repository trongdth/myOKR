// Pomodoro storage helpers — Automerge persistence + Tauri notifications/audio

import { getAutomergeDoc, updateAutomergeDoc, sanitizeForAutomerge, plainId } from './automerge-storage';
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

/**
 * Safely complete a pomodoro for a single active task in the Automerge document.
 */
export async function completePomodoroForTask(taskId: string, now: string): Promise<PomodoroTask[]> {
  let updatedTasks: PomodoroTask[] = [];
  await updateAutomergeDoc('Complete pomodoro for task', (d) => {
    if (!Array.isArray(d.tasks)) {
      d.tasks = [];
    }
    const idx = d.tasks.findIndex((t) => t && t.id === taskId);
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
    const tasks = Array.isArray(doc.tasks)
      ? doc.tasks.map((t, i) => normalizeTask(t, i)).filter((t): t is PomodoroTask => t !== null)
      : [];
    return JSON.parse(JSON.stringify(tasks));
  } catch {
    return [];
  }
}

export async function saveTasks(tasks: PomodoroTask[]): Promise<void> {
  await updateAutomergeDoc('Update tasks', (d) => {
    d.tasks = sanitizeForAutomerge(tasks);
  });
  notifyDataChanged();
}

export async function assignTaskKeyResults(assignments: Record<string, string>): Promise<void> {
  await updateAutomergeDoc('Assign tasks to key results', (d) => {
    const tasks = Array.isArray(d.tasks) ? d.tasks : [];
    for (const [taskId, keyResultId] of Object.entries(assignments)) {
      const task = tasks.find((t) => plainId(t) === taskId);
      if (task) {
        if (keyResultId) task.keyResultId = keyResultId;
        else delete task.keyResultId;
      }
    }
  });
  notifyDataChanged();
}

export async function appendTask(task: PomodoroTask): Promise<PomodoroTask[]> {
  let updatedTasks: PomodoroTask[] = [];
  await updateAutomergeDoc('Append task', (d) => {
    if (!Array.isArray(d.tasks)) d.tasks = [];
    if (!d.tasks.some((t) => t && t.id === task.id)) {
      d.tasks.push(sanitizeForAutomerge(task));
    }
    updatedTasks = d.tasks.map((t, i) => normalizeTask(t, i)).filter((t): t is PomodoroTask => t !== null);
  });
  return updatedTasks;
}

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
